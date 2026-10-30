import { Op } from 'sequelize';
import sequelize from '../config/database.js';
import { Vehicle, DeviceAssignment, VehicleSpec, VehicleDailyMileage, VehicleOdometerAnchor, TrackerCounterState, CompanyDevice, DEFAULT_COMPANY_ID } from '../models/index.js';
import {
  getTraccarDevice,
  getTraccarDevicesByIds,
  getAllTraccarDevicesWithAttributes,
  getTraccarLatestPositionsByDeviceIds,
  upsertTraccarDeviceAttribute,
  updateTraccarDeviceName,
} from '../config/traccar.js';
import { resolveVehicleDisplayFromModels } from '../utils/resolveVehicleDisplay.js';
import { ensureDeviceInCompany, reconcileCompanyTraccarUsers } from './companyProvisioningService.js';
import { emitDomainEvent } from '../events/eventBus.js';
import { EVENT_NAMES } from '../events/eventNames.js';
import { normalizePositionTelemetry } from '../utils/normalizeTelemetry.js';
import {
  parseTraccarAttributesRaw,
  parseDeviceFleetConfig,
  mergeFleetConfigFromBody,
} from '../utils/fleetConfigUtils.js';
import { updateVehicleSpec, getVehicleSpec, getTankCapacitySource } from './vehicleSpecService.js';
import { applyTrackerAssignment } from './trackerAssignmentService.js';
import { summarizeForVehicle } from '../repositories/serviceRecordRepository.js';
import { buildVehicleAttachmentPath } from '../middleware/vehicleUpload.js';
import { loadCompanyMaintenanceDueState, loadVehicleMaintenanceDueState } from '../maintenance/maintenanceTraccarAdapter.js';
import { buildRoutineServiceSummaryByVehicle } from '../maintenance/routineServiceSummary.js';
import { buildEvidenceFromBatch } from '../vehicleEngine/odometer/collectEvidence.js';
import { resolveOdometerFromEvidence } from '../vehicleEngine/odometer/resolveVehicleOdometer.js';
import { formatOdometerProvenance } from '../vehicleEngine/odometer/formatOdometerResponse.js';
import { liveAcceptedCounter, readingFromPosition } from '../vehicleEngine/readings/acceptedReadings.js';
import { evaluateAndPersistActivityStates } from '../vehicleEngine/activity/activityStateService.js';
import { buildDailyMileageDto } from '../vehicleEngine/mileage/dailyMileageReadModel.js';
import { localDateString, DEFAULT_BUSINESS_TIMEZONE } from '../utils/businessDay.js';

/**
 * Canonical odometer fields for an unassigned/evidence-less vehicle — mirrors
 * the defaults used by registryBuilder.js / formatOdometerResponse.js so the
 * fleet list, vehicle detail, and maintenance surfaces agree on vocabulary.
 */
const UNAVAILABLE_ODOMETER_STATE = {
  odometerKm: null,
  odometerConfidence: 'unavailable',
  odometerDriftPct: null,
  odometerDriftClass: 'unknown',
  ...formatOdometerProvenance(null),
};

/**
 * Resolve canonical odometer for one vehicle from already-batch-loaded rows
 * (no per-vehicle Traccar/DB query). Same engine as the single-vehicle path
 * (resolveOdometerFromEvidence) — only the evidence-gathering differs.
 *
 * The anchor is the VEHICLE's (vehicle_odometer_anchors), never one read off the tracker: a tracker that
 * was on another vehicle must not bring that vehicle's mileage with it.
 * @param {{ device: object|null, position: object|null, anchor: object|null, deviceId: number|null }}
 */
function resolveOdometerForMergedRow({ device, position, anchor, deviceId, trackerState = null }) {
  const rawAttrs = position?.attributes && typeof position.attributes === 'object'
    ? position.attributes
    : null;

  // The counter that advances the mileage is the ACCEPTED one (remembered state extended to the latest
  // position with the ingest's own rules): a glitching tracker never reaches the odometer.
  let acceptedCounter = null;
  if (deviceId != null) {
    const remembered = trackerState && (!trackerState.vehicleId || !anchor || !anchor.vehicleId
      || String(trackerState.vehicleId) === String(anchor.vehicleId)) ? trackerState : null;
    const latest = position
      ? readingFromPosition({ id: position.id, fixtime: position.fixtime, attributes: rawAttrs }, remembered?.attribute ?? null)
      : null;
    acceptedCounter = liveAcceptedCounter(remembered, latest?.rawKm != null && latest?.fixMs != null ? latest : null, { nowMs: Date.now() });
  }

  const evidence = buildEvidenceFromBatch({
    deviceStatus: device?.status ?? null,
    deviceLastUpdate: device?.lastupdate ?? null,
    positionFixTime: position?.fixtime ?? null,
    positionAttributes: rawAttrs,
    anchor,
    deviceId,
    acceptedCounter,
  });
  const state = resolveOdometerFromEvidence(evidence);
  return {
    odometerKm: state.odometerKm,
    odometerConfidence: state.odometerConfidence,
    odometerDriftPct: state.odometerDriftPct,
    odometerDriftClass: state.odometerDriftClass,
    ...formatOdometerProvenance(state),
  };
}

/**
 * v1 merged vehicle DTO — single shape for list and get-by-id.
 * Merge logic lives only in this module (see fleet plan).
 */
export function toMergedDto(vehicle, assignment, deviceMap, positionMap, specMap, anchorMap = new Map(), stateMap = new Map()) {
  const base = {
    id: vehicle.id,
    name: vehicle.name,
    companyId: vehicle.companyId ?? null,
    plateNumber: vehicle.plateNumber ?? null,
    notes: vehicle.notes ?? null,
    make: vehicle.make ?? null,
    model: vehicle.model ?? null,
    homeBaseLabel: vehicle.homeBaseLabel ?? null,
    photoUrl: vehicle.photoFileId ? buildVehicleAttachmentPath(vehicle.photoFileId) : null,
  };

  const anchor = anchorMap.get(vehicle.id) ?? anchorMap.get(String(vehicle.id)) ?? null;

  if (!assignment) {
    return {
      ...base,
      assignment: null,
      device: null,
      position: null,
      vehicleSpec: null,
      fleetConfig: null,
      // No tracker, but the vehicle still owns its accepted mileage: show it, held and flagged,
      // rather than blank. (No anchor at all => unavailable, as before.)
      ...(anchor
        ? resolveOdometerForMergedRow({ device: null, position: null, anchor, deviceId: null })
        : UNAVAILABLE_ODOMETER_STATE),
    };
  }

  const deviceId = Number(assignment.deviceId);
  const tr = deviceMap.get(deviceId);
  const pos = positionMap.get(deviceId);
  const spec = specMap.get(deviceId);

  const assignmentDto = {
    deviceId,
    assignedAt: assignment.assignedAt?.toISOString?.() || assignment.assignedAt,
  };

  const deviceDto = tr
    ? {
        id: tr.id,
        name: tr.name,
        status: tr.status,
        uniqueId: tr.uniqueid ?? tr.uniqueId ?? null,
        lastUpdate: tr.lastupdate ? new Date(tr.lastupdate).toISOString() : null,
      }
    : null;

  let positionDto = null;
  if (pos && pos.latitude != null && pos.longitude != null) {
    const attrs = pos.attributes && typeof pos.attributes === 'object' ? pos.attributes : {};
    positionDto = {
      latitude: Number(pos.latitude),
      longitude: Number(pos.longitude),
      speed: pos.speed != null ? Number(pos.speed) : null,
      course: pos.course != null ? Number(pos.course) : null,
      altitude: pos.altitude != null ? Number(pos.altitude) : null,
      fixTime: pos.fixtime ? new Date(pos.fixtime).toISOString() : null,
      telemetry: normalizePositionTelemetry(attrs),
    };
  }

  const vehicleSpecDto = spec
    ? {
        tankCapacity: spec.tankCapacity,
        tankCapacitySource: getTankCapacitySource(spec),
        fuelEfficiency: spec.fuelEfficiency,
        fuelType: spec.fuelType,
      }
    : null;

  const devAttrs = tr ? parseTraccarAttributesRaw(tr.attributes) : {};
  const fleetConfig = tr ? parseDeviceFleetConfig(devAttrs) : null;

  // Canonical odometer, resolved from the same tr/pos/spec rows already
  // batch-loaded above — no extra query per vehicle. Independent of the
  // lat/lng guard on positionDto: mileage evidence doesn't require a GPS fix.
  const odometerState = resolveOdometerForMergedRow({ device: tr, position: pos, anchor, deviceId, trackerState: stateMap.get(deviceId) ?? null });

  return {
    ...base,
    assignment: assignmentDto,
    device: deviceDto,
    position: positionDto,
    vehicleSpec: vehicleSpecDto,
    fleetConfig,
    ...odometerState,
  };
}

async function loadMergeMapsForDeviceIds(deviceIds) {
  const deviceMap = new Map();
  const positionMap = new Map();

  if (deviceIds?.length) {
    try {
      const devices = await getTraccarDevicesByIds(deviceIds);
      for (const d of devices) {
        deviceMap.set(Number(d.id), d);
      }
    } catch (err) {
      console.error('[vehicleFleet] Traccar device batch load failed (listing still works without device fields):', err?.message || err);
    }
    try {
      const positions = await getTraccarLatestPositionsByDeviceIds(deviceIds);
      for (const p of positions) {
        if (p.deviceId != null) positionMap.set(Number(p.deviceId), p);
      }
    } catch (err) {
      console.error('[vehicleFleet] Traccar position batch load failed (listing still works without positions):', err?.message || err);
    }
  }

  const specs = deviceIds.length
    ? await VehicleSpec.findAll({ where: { deviceId: { [Op.in]: deviceIds } } })
    : [];
  const specMap = new Map(specs.map((s) => [Number(s.deviceId), s]));
  return { deviceMap, positionMap, specMap };
}

/** The remembered accepted state of each tracker, in one query. */
async function loadTrackerStateMap(deviceIds) {
  if (!deviceIds?.length) return new Map();
  const states = await TrackerCounterState.findAll({ where: { deviceId: { [Op.in]: deviceIds } } });
  return new Map(states.map((s) => [Number(s.deviceId), s]));
}

/** The current (not superseded) anchor of each vehicle, in one query. */
async function loadCurrentAnchorMap(vehicleIds) {
  if (!vehicleIds?.length) return new Map();
  const anchors = await VehicleOdometerAnchor.findAll({
    where: { vehicleId: { [Op.in]: vehicleIds }, supersededAt: null },
  });
  return new Map(anchors.map((a) => [String(a.vehicleId), a]));
}

async function syncVehicleDeviceLabels(vehicle, deviceId) {
  const display = resolveVehicleDisplayFromModels(vehicle);
  await upsertTraccarDeviceAttribute(deviceId, 'vehicleName', display.primary);
  if (vehicle.plateNumber) {
    await upsertTraccarDeviceAttribute(deviceId, 'plateNumber', vehicle.plateNumber);
  }
  await upsertTraccarDeviceAttribute(deviceId, 'fleetVehicleId', String(vehicle.id));
  await updateTraccarDeviceName(deviceId, display.primary);
}

export async function assertVehicleInTenant(vehicleId, companyId = DEFAULT_COMPANY_ID) {
  const vehicle = await Vehicle.findByPk(vehicleId);
  if (!vehicle) {
    const err = new Error('Vehicle not found');
    err.statusCode = 404;
    throw err;
  }
  // vehicle.companyId is NOT NULL as of the 20260908 migration — no longer
  // possible for a companyless vehicle to silently skip this comparison
  // (Vehicle Visibility Audit, B6 / D5). companyId itself may still be
  // falsy here (platform callers pass null/undefined for "no scoping").
  if (companyId && vehicle.companyId !== companyId) {
    const err = new Error('Vehicle not found');
    err.statusCode = 404;
    throw err;
  }
  return vehicle;
}

/**
 * Resolves the active Traccar device id for a vehicle already confirmed to
 * belong to companyId. Used by callers that act on a Traccar-side id keyed
 * to a device (e.g. a maintenance schedule) rather than the vehicle itself —
 * see maintenanceController.js's resetTraccarMaintenanceHandler, which needs
 * this to confirm a caller-supplied maintenanceId actually belongs to their
 * own vehicle's device before touching it (Vehicle Visibility Audit, D3).
 */
export async function assertVehicleDeviceInTenant(vehicleId, companyId = DEFAULT_COMPANY_ID) {
  await assertVehicleInTenant(vehicleId, companyId);
  const assignment = await DeviceAssignment.findOne({ where: { vehicleId, isActive: true } });
  if (!assignment) {
    const err = new Error('Vehicle has no assigned device');
    err.statusCode = 400;
    throw err;
  }
  return Number(assignment.deviceId);
}

/**
 * Throws 404 unless deviceId has an active assignment to a vehicle owned by companyId.
 * Used to scope device-keyed resources (e.g. VehicleSpec) to the caller's tenant.
 */
export async function assertDeviceInTenant(deviceId, companyId = DEFAULT_COMPANY_ID) {
  const scopedCompanyId = companyId || DEFAULT_COMPANY_ID;
  const assignment = await DeviceAssignment.findOne({
    where: { deviceId, isActive: true },
  });
  if (!assignment) {
    const err = new Error('Vehicle specification not found');
    err.statusCode = 404;
    throw err;
  }
  await assertVehicleInTenant(assignment.vehicleId, scopedCompanyId);
}

export async function createVehicle({ name, plateNumber, companyId }) {
  const trimmed = (name || '').trim();
  if (!trimmed) {
    const err = new Error('name is required');
    err.statusCode = 400;
    throw err;
  }
  const plate = plateNumber != null && String(plateNumber).trim() !== ''
    ? String(plateNumber).trim()
    : null;

  // Duplicate check: same name (case-insensitive) or same plate
  const scopedCompanyId = companyId || DEFAULT_COMPANY_ID;
  const orConditions = [{ name: trimmed }];
  if (plate) orConditions.push({ plateNumber: plate });
  const existing = await Vehicle.findOne({
    where: { companyId: scopedCompanyId, [Op.or]: orConditions },
  });
  if (existing) {
    const field = existing.name.toLowerCase() === trimmed.toLowerCase() ? 'name' : 'plate number';
    const err = new Error(`A vehicle with that ${field} already exists`);
    err.statusCode = 409;
    throw err;
  }

  return Vehicle.create({
    name: trimmed,
    plateNumber: plate,
    companyId: companyId || DEFAULT_COMPANY_ID,
  });
}

export async function updateVehicle(id, { name, plateNumber }, auth = null) {
  const vehicle = await Vehicle.findByPk(id);
  if (!vehicle) {
    const err = new Error('Vehicle not found');
    err.statusCode = 404;
    throw err;
  }
  if (auth) {
    const { canAccessCompany } = await import('./scopeValidationService.js');
    if (!canAccessCompany(auth, vehicle.companyId)) {
      const err = new Error('Vehicle not found');
      err.statusCode = 404;
      throw err;
    }
  }
  const trimmed = (name || '').trim();
  if (!trimmed) {
    const err = new Error('name is required');
    err.statusCode = 400;
    throw err;
  }
  const plate = plateNumber != null && String(plateNumber).trim() !== ''
    ? String(plateNumber).trim()
    : null;

  // Duplicate check: exclude this vehicle
  const orConditions = [{ name: trimmed }];
  if (plate) orConditions.push({ plateNumber: plate });
  const existing = await Vehicle.findOne({
    where: { [Op.or]: orConditions, id: { [Op.ne]: id } },
  });
  if (existing) {
    const field = existing.name.toLowerCase() === trimmed.toLowerCase() ? 'name' : 'plate number';
    const err = new Error(`A vehicle with that ${field} already exists`);
    err.statusCode = 409;
    throw err;
  }

  await vehicle.update({ name: trimmed, plateNumber: plate });
  return getVehicleMerged(id, auth);
}

export async function patchVehicleFields(id, fields = {}, auth = null) {
  const vehicle = await Vehicle.findByPk(id);
  if (!vehicle) {
    const err = new Error('Vehicle not found');
    err.statusCode = 404;
    throw err;
  }
  if (auth) {
    const { canAccessCompany } = await import('./scopeValidationService.js');
    if (!canAccessCompany(auth, vehicle.companyId)) {
      const err = new Error('Vehicle not found');
      err.statusCode = 404;
      throw err;
    }
  }

  const patch = {};
  if (fields.notes !== undefined) patch.notes = fields.notes != null ? String(fields.notes) : null;
  if (fields.make !== undefined) patch.make = fields.make != null ? String(fields.make).trim() || null : null;
  if (fields.model !== undefined) patch.model = fields.model != null ? String(fields.model).trim() || null : null;
  if (fields.homeBaseLabel !== undefined) {
    patch.homeBaseLabel = fields.homeBaseLabel != null ? String(fields.homeBaseLabel).trim() || null : null;
  }
  if (fields.photoFileId !== undefined) {
    patch.photoFileId = fields.photoFileId != null ? String(fields.photoFileId) : null;
  }

  if (Object.keys(patch).length === 0) {
    const err = new Error('No valid fields to update');
    err.statusCode = 400;
    throw err;
  }

  await vehicle.update(patch);
  return getVehicleMerged(id, auth);
}

export async function deleteVehicle(id, auth = null) {
  const vid = String(id);
  const vehicle = await Vehicle.findByPk(vid);
  if (!vehicle) {
    const err = new Error('Vehicle not found');
    err.statusCode = 404;
    throw err;
  }
  if (auth) {
    const { canAccessCompany } = await import('./scopeValidationService.js');
    if (!canAccessCompany(auth, vehicle.companyId)) {
      const err = new Error('Vehicle not found');
      err.statusCode = 404;
      throw err;
    }
  }

  const activeAssignment = await DeviceAssignment.findOne({
    where: { vehicleId: vid, isActive: true },
  });

  await sequelize.transaction(async (transaction) => {
    // Rows must be removed — FK is ON DELETE RESTRICT; soft-deactivate alone blocks destroy().
    await DeviceAssignment.destroy({ where: { vehicleId: vid }, transaction });
    await vehicle.destroy({ transaction });
  });

  if (activeAssignment?.deviceId != null) {
    try {
      await upsertTraccarDeviceAttribute(Number(activeAssignment.deviceId), 'fleetVehicleId', null);
      await upsertTraccarDeviceAttribute(Number(activeAssignment.deviceId), 'vehicleName', null);
    } catch (traccarErr) {
      console.warn(
        'Vehicle deleted in Postgres but Traccar device labels were not cleared:',
        traccarErr?.message || traccarErr,
      );
    }
  }
}

/** Traccar device ids with an active fleet assignment for the company (no Traccar HTTP). */
export async function listAssignedDeviceIdsForCompany(companyId = DEFAULT_COMPANY_ID) {
  const scopedCompanyId = companyId || DEFAULT_COMPANY_ID;
  const vehicles = await Vehicle.findAll({
    where: { companyId: scopedCompanyId },
    attributes: ['id'],
  });
  if (!vehicles.length) return [];

  const vehicleIds = vehicles.map((v) => v.id);
  const assignments = await DeviceAssignment.findAll({
    where: { vehicleId: { [Op.in]: vehicleIds }, isActive: true },
    attributes: ['deviceId'],
  });

  return [...new Set(
    assignments
      .map((a) => Number(a.deviceId))
      .filter((id) => Number.isFinite(id) && id > 0),
  )].sort((a, b) => a - b);
}

export async function listVehiclesMerged(auth) {
  const { getAccessibleCompanyIds } = await import('./scopeValidationService.js');
  const accessibleIds = getAccessibleCompanyIds(auth);

  // If auth is not provided or no access, use default company
  let companyIds = accessibleIds;
  if (!companyIds) {
    companyIds = [DEFAULT_COMPANY_ID];
  }

  // Build WHERE clause for accessible companies
  let where = {};
  if (companyIds && Array.isArray(companyIds)) {
    if (companyIds.length === 1) {
      where.companyId = companyIds[0];
    } else if (companyIds.length > 1) {
      where.companyId = { [Op.in]: companyIds };
    }
  }

  const vehicles = await Vehicle.findAll({
    where,
    order: [['name', 'ASC']],
  });
  const vehicleIds = vehicles.map((v) => v.id);
  const assignments = vehicleIds.length
    ? await DeviceAssignment.findAll({
        where: { vehicleId: { [Op.in]: vehicleIds }, isActive: true },
      })
    : [];
  const assignmentByVehicleId = new Map(assignments.map((a) => [a.vehicleId, a]));
  const deviceIds = [...new Set(assignments.map((a) => Number(a.deviceId)))];
  const { deviceMap, positionMap, specMap } = await loadMergeMapsForDeviceIds(deviceIds);
  const anchorMap = await loadCurrentAnchorMap(vehicleIds);
  const stateMap = await loadTrackerStateMap(deviceIds);

  // Merged DTOs first: they carry the canonical odometer resolved from the rows above,
  // and the maintenance section below is measured against exactly that number.
  const dtoByVehicleId = new Map(vehicles.map((v) => [
    v.id,
    toMergedDto(v, assignmentByVehicleId.get(v.id), deviceMap, positionMap, specMap, anchorMap, stateMap),
  ]));
  const odometerKmByDevice = new Map();
  for (const v of vehicles) {
    const assignment = assignmentByVehicleId.get(v.id);
    if (assignment) odometerKmByDevice.set(Number(assignment.deviceId), dtoByVehicleId.get(v.id).odometerKm ?? null);
  }

  let routineByVehicle = new Map();
  try {
    // For Partners with multiple customer companies, load maintenance state for each accessible company
    // For backward compatibility, handle both single company and multiple companies
    const effectiveCompanyId = Array.isArray(companyIds) && companyIds.length > 0 ? companyIds[0] : DEFAULT_COMPANY_ID;
    const dueState = await loadCompanyMaintenanceDueState(effectiveCompanyId, { odometerKmByDevice });
    routineByVehicle = buildRoutineServiceSummaryByVehicle(dueState);
  } catch {
    routineByVehicle = new Map();
  }

  // Canonical, persisted activity state — one batched evaluation for the
  // whole company (not one call per vehicle), reusing device/position rows
  // already fetched above.
  let activityByVehicle = new Map();
  try {
    const activityRows = vehicles
      .filter((v) => assignmentByVehicleId.has(v.id))
      .map((v) => {
        const deviceId = Number(assignmentByVehicleId.get(v.id).deviceId);
        const device = deviceMap.get(deviceId);
        const position = positionMap.get(deviceId);
        return {
          vehicleId: v.id,
          deviceId,
          deviceStatus: device?.status ?? null,
          deviceLastUpdate: device?.lastupdate ?? null,
          positionSpeed: position?.speed != null ? Number(position.speed) : null,
          positionFixTime: position?.fixtime ?? null,
        };
      });
    activityByVehicle = await evaluateAndPersistActivityStates(activityRows);
  } catch {
    activityByVehicle = new Map();
  }

  // Today's daily-mileage ledger rows (maintained by jobs/dailyMileageScheduler)
  // in one batched query. The DTO prefers a live diff against the odometer
  // resolved above, so "distance today" is as fresh as this request.
  let dailyMileageByVehicle = new Map();
  try {
    const today = localDateString(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const dmRows = vehicleIds.length
      ? await VehicleDailyMileage.findAll({ where: { localDate: today, vehicleId: { [Op.in]: vehicleIds } } })
      : [];
    dailyMileageByVehicle = new Map(dmRows.map((r) => [String(r.vehicleId), r]));
  } catch {
    dailyMileageByVehicle = new Map();
  }

  return vehicles.map((v) => {
    const dto = dtoByVehicleId.get(v.id);
    dto.routineService = routineByVehicle.get(String(v.id)) ?? null;
    dto.activityState = activityByVehicle.get(String(v.id)) ?? null;
    dto.dailyMileage = buildDailyMileageDto(dailyMileageByVehicle.get(String(v.id)) ?? null, dto.odometerKm, { confidence: dto.odometerConfidence });
    return dto;
  });
}

export async function getVehicleMerged(id, auth = null) {
  const vehicle = await Vehicle.findByPk(id);
  if (!vehicle) return null;

  // Validate scope if auth is provided
  if (auth) {
    const { canAccessCompany } = await import('./scopeValidationService.js');
    if (!canAccessCompany(auth, vehicle.companyId)) {
      return null; // Return null for 404 (don't leak that vehicle exists)
    }
  }

  const assignment = await DeviceAssignment.findOne({
    where: { vehicleId: id, isActive: true },
  });
  const deviceIds = assignment ? [Number(assignment.deviceId)] : [];
  const { deviceMap, positionMap, specMap } = await loadMergeMapsForDeviceIds(deviceIds);

  const anchorMap = await loadCurrentAnchorMap([vehicle.id]);
  const stateMap = await loadTrackerStateMap(deviceIds);
  const merged = toMergedDto(vehicle, assignment, deviceMap, positionMap, specMap, anchorMap, stateMap);
  const effectiveCompanyId = vehicle.companyId || DEFAULT_COMPANY_ID;
  merged.serviceSummary = await summarizeForVehicle(id, effectiveCompanyId);

  // NUMZFLEET's own Driver ↔ Vehicle assignment (authoritative) — not a
  // Traccar device ↔ driver read. Dashboard/Overview/Setup all consume this
  // single field instead of independently querying Traccar.
  try {
    merged.driver = await getVehicleDriverDto(id);
  } catch {
    merged.driver = null;
  }

  // Authoritative routine-service signal (actual Traccar schedule, tagged
  // numzServicePackage) — not the cached numzFleetConfig.routineService
  // pointer. Device-scoped lookup, no full-fleet scan (matches the batched
  // company-wide computation already used by listVehiclesMerged).
  try {
    const dueState = await loadVehicleMaintenanceDueState(effectiveCompanyId, id, { odometerKm: merged.odometerKm ?? null });
    merged.routineService = buildRoutineServiceSummaryByVehicle(dueState).get(String(id)) ?? null;
  } catch {
    merged.routineService = null;
  }

  // Same canonical, persisted activity-state path as listVehiclesMerged —
  // single-vehicle batch of one, still going through one shared resolver.
  if (assignment) {
    try {
      const deviceId = Number(assignment.deviceId);
      const device = deviceMap.get(deviceId);
      const position = positionMap.get(deviceId);
      const activity = await evaluateAndPersistActivityStates([{
        vehicleId: id,
        deviceId,
        deviceStatus: device?.status ?? null,
        deviceLastUpdate: device?.lastupdate ?? null,
        positionSpeed: position?.speed != null ? Number(position.speed) : null,
        positionFixTime: position?.fixtime ?? null,
      }]);
      merged.activityState = activity.get(String(id)) ?? null;
    } catch {
      merged.activityState = null;
    }
  } else {
    merged.activityState = null;
  }

  // Same daily-mileage read model as listVehiclesMerged, single-row lookup.
  try {
    const today = localDateString(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const dmRow = await VehicleDailyMileage.findOne({ where: { vehicleId: id, localDate: today } });
    merged.dailyMileage = buildDailyMileageDto(dmRow, merged.odometerKm, { confidence: merged.odometerConfidence });
  } catch {
    merged.dailyMileage = null;
  }

  return merged;
}

export async function listDeviceAssignments(vehicleId, companyId = null) {
  const vehicle = await Vehicle.findByPk(vehicleId);
  if (!vehicle) return null;
  // vehicle.companyId is NOT NULL as of the 20260908 migration (see
  // assertVehicleInTenant); companyId itself may still be falsy for
  // unscoped/platform callers.
  if (companyId && vehicle.companyId !== companyId) return null;
  const rows = await DeviceAssignment.findAll({
    where: { vehicleId: String(vehicleId) },
    order: [['assignedAt', 'DESC']],
  });
  return rows.map((r) => ({
    id: r.id,
    deviceId: Number(r.deviceId),
    assignedAt: r.assignedAt?.toISOString?.() || r.assignedAt,
    unassignedAt: r.unassignedAt?.toISOString?.() || r.unassignedAt,
    isActive: r.isActive,
  }));
}

/**
 * Deactivate active rows for this vehicle and this device, then insert a new active row.
 */
export async function assignDevice(vehicleId, deviceId, options = {}) {
  const vid = String(vehicleId);
  const did = Number(deviceId);
  const actorUserId = options.actorUserId != null ? Number(options.actorUserId) : null;
  const auth = options.auth || null;

  if (!Number.isFinite(did) || did <= 0) {
    const err = new Error('deviceId must be a positive Traccar device id');
    err.statusCode = 400;
    throw err;
  }

  const vehicle = await Vehicle.findByPk(vid);
  if (!vehicle) {
    const err = new Error('Vehicle not found');
    err.statusCode = 404;
    throw err;
  }

  // SECURITY FIX: Validate that user can access this vehicle's company
  if (auth) {
    const { canAccessCompany } = await import('./scopeValidationService.js');
    if (!canAccessCompany(auth, vehicle.companyId)) {
      const err = new Error('Access denied - You do not have permission to access this vehicle');
      err.statusCode = 403;
      throw err;
    }
  }

  // Device-hijack guard: a Traccar device id is a small, guessable integer.
  // Without this check, any manager who can access SOME vehicle in their own
  // company could reassign a device already claimed by a different company
  // (Vehicle Visibility Audit, B5 / D4) — ensureDeviceInCompany below would
  // otherwise silently move it. Platform callers may still move a device
  // between companies deliberately.
  const existingDeviceLink = await CompanyDevice.findOne({ where: { traccarDeviceId: did } });
  if (existingDeviceLink && existingDeviceLink.companyId !== vehicle.companyId) {
    const isPlatform = auth?.activeContext?.type === 'platform';
    if (!isPlatform) {
      const err = new Error(
        'This device is already assigned to another company. A platform administrator must release it first.',
      );
      err.statusCode = 409;
      throw err;
    }
  }

  const trDevice = await getTraccarDevice(did);
  if (!trDevice) {
    const err = new Error('Traccar device not found');
    err.statusCode = 404;
    throw err;
  }

  const previousVehicleAssignment = await DeviceAssignment.findOne({
    where: { vehicleId: vid, isActive: true },
  });

  // Attach the tracker. The vehicle keeps its mileage (the new tracker's evidence is provisional until
  // reconciled), a tracker taken from another vehicle never brings that vehicle's mileage along, the
  // unobserved interval is recorded, and the vehicle's maintenance schedules follow it to the new tracker.
  // Serialised against concurrent assignments of this vehicle or this tracker; see trackerAssignmentService.
  const { assignment: newAssignment } = await applyTrackerAssignment({
    vehicleId: vid,
    deviceId: did,
    actorUserId,
  });
  const assignedAt = newAssignment.assignedAt instanceof Date ? newAssignment.assignedAt : new Date(newAssignment.assignedAt);

  try {
    await syncVehicleDeviceLabels(vehicle, did);
    await ensureDeviceInCompany(vehicle.companyId || DEFAULT_COMPANY_ID, did, vid);
    // Keep the company's Traccar-side users in sync with its device group
    // every time its device roster changes — the missing half of
    // ensureDeviceInCompany, which only ever moved the device itself
    // (Vehicle Visibility Audit, B3 / D1). Additive/idempotent; failures are
    // non-fatal, same as the Traccar sync calls above.
    await reconcileCompanyTraccarUsers(vehicle.companyId || DEFAULT_COMPANY_ID);
    await getVehicleSpec(did);
  } catch (err) {
    console.error('[vehicleFleet] label sync after assign failed:', err?.message || err);
  }

  emitDomainEvent(EVENT_NAMES.VEHICLE_ASSIGNED, {
    vehicleId: Number(vid),
    deviceId: did,
    vehicleName: vehicle.name,
    previousDeviceId: previousVehicleAssignment ? Number(previousVehicleAssignment.deviceId) : null,
    assignedAt: assignedAt.toISOString(),
    actorUserId: Number.isFinite(actorUserId) ? actorUserId : null,
  });

  return getVehicleMerged(vid);
}

function driverToDto(driver) {
  if (!driver) return null;
  return {
    id: driver.id,
    name: driver.name,
    phone: driver.phone ?? null,
    uniqueId: driver.uniqueId,
    status: driver.status,
  };
}

/** The driver currently assigned to a vehicle, or null — used to enrich getVehicleMerged's DTO. */
export async function getVehicleDriverDto(vehicleId) {
  const { Driver, DriverAssignment } = await import('../models/index.js');
  const assignment = await DriverAssignment.findOne({ where: { vehicleId, isActive: true } });
  if (!assignment) return null;
  const driver = await Driver.findByPk(assignment.driverId);
  return driverToDto(driver);
}

/**
 * The phone of the driver currently assigned to whatever vehicle a device
 * belongs to — the mobile "Call Driver" action only has a Traccar deviceId
 * to start from. Company-scoped like assertDeviceInTenant: an unowned or
 * unassigned device resolves to null rather than leaking another company's
 * driver data, so a not-found and a cross-company lookup look identical to
 * the caller.
 */
export async function getDriverPhoneByDeviceId(deviceId, auth = null) {
  const assignment = await DeviceAssignment.findOne({ where: { deviceId, isActive: true } });
  if (!assignment) return null;
  if (auth) {
    const { canAccessCompany } = await import('./scopeValidationService.js');
    const vehicle = await Vehicle.findByPk(assignment.vehicleId);
    if (!vehicle || !canAccessCompany(auth, vehicle.companyId)) return null;
  }
  const driver = await getVehicleDriverDto(assignment.vehicleId);
  return driver?.phone ?? null;
}

/**
 * NUMZFLEET Driver ↔ Vehicle assignment — the authoritative relationship
 * (see docs on the driver domain). Mirrors assignDevice's own security
 * shape exactly: the vehicle must belong to the caller's company, AND the
 * selected resource (here, the driver) must too — this is the enforcement
 * point that closes "Company A driver → Company B vehicle" and its mirror,
 * which no check anywhere previously covered (Driver ↔ Person/User ↔
 * Vehicle tenancy audit, Scenario C/D).
 *
 * Traccar's device ↔ driver link is synced best-effort afterward, using
 * whatever device this vehicle currently has assigned — a projection, never
 * the source of truth.
 */
export async function assignDriverToVehicle(vehicleId, driverId, options = {}) {
  const { Driver, DriverAssignment } = await import('../models/index.js');
  const auth = options.auth || null;
  const vid = String(vehicleId);

  const vehicle = await Vehicle.findByPk(vid);
  if (!vehicle) {
    const err = new Error('Vehicle not found');
    err.statusCode = 404;
    throw err;
  }

  const driver = await Driver.findByPk(driverId);
  if (!driver) {
    const err = new Error('Driver not found');
    err.statusCode = 404;
    throw err;
  }

  if (auth) {
    const { canAccessCompany } = await import('./scopeValidationService.js');
    if (!canAccessCompany(auth, vehicle.companyId)) {
      const err = new Error('Access denied - You do not have permission to access this vehicle');
      err.statusCode = 403;
      throw err;
    }
    if (!canAccessCompany(auth, driver.companyId)) {
      const err = new Error('Access denied - You do not have permission to access this driver');
      err.statusCode = 403;
      throw err;
    }
  }

  // The hard invariant, independent of who is asking: a driver can only ever
  // be assigned to a vehicle in its own company. canAccessCompany alone
  // isn't enough — a platform identity can legitimately access both a
  // Company A vehicle and a Company B driver individually, which must still
  // not be allowed to pair them together.
  if (driver.companyId !== vehicle.companyId) {
    const err = new Error('Driver and vehicle belong to different companies');
    err.statusCode = 409;
    throw err;
  }

  const assignedAt = new Date();
  await sequelize.transaction(async (t) => {
    await DriverAssignment.update(
      { isActive: false, unassignedAt: assignedAt },
      { where: { vehicleId: vid, isActive: true }, transaction: t },
    );
    await DriverAssignment.create(
      { vehicleId: vid, driverId: driver.id, isActive: true, assignedAt },
      { transaction: t },
    );
  });

  try {
    const activeDevice = await DeviceAssignment.findOne({ where: { vehicleId: vid, isActive: true } });
    if (activeDevice && driver.traccarDriverId != null) {
      const { syncDeviceDriverLink } = await import('../modules/drivers/driverTraccarSync.js');
      await syncDeviceDriverLink(Number(activeDevice.deviceId), driver.traccarDriverId, true);
    }
  } catch (err) {
    console.warn('[vehicleFleet] driver-device Traccar sync after assign failed (non-fatal):', err?.message || err);
  }

  return { vehicleId: vid, driver: driverToDto(driver), assignedAt: assignedAt.toISOString() };
}

/** Removes the vehicle's active driver assignment, if any. Idempotent. */
export async function unassignDriverFromVehicle(vehicleId, options = {}) {
  const { Driver, DriverAssignment } = await import('../models/index.js');
  const auth = options.auth || null;
  const vid = String(vehicleId);

  const vehicle = await Vehicle.findByPk(vid);
  if (!vehicle) {
    const err = new Error('Vehicle not found');
    err.statusCode = 404;
    throw err;
  }
  if (auth) {
    const { canAccessCompany } = await import('./scopeValidationService.js');
    if (!canAccessCompany(auth, vehicle.companyId)) {
      const err = new Error('Access denied - You do not have permission to access this vehicle');
      err.statusCode = 403;
      throw err;
    }
  }

  const active = await DriverAssignment.findOne({ where: { vehicleId: vid, isActive: true } });
  if (!active) {
    return { vehicleId: vid, driver: null };
  }

  const driver = await Driver.findByPk(active.driverId);
  await active.update({ isActive: false, unassignedAt: new Date() });

  try {
    const activeDevice = await DeviceAssignment.findOne({ where: { vehicleId: vid, isActive: true } });
    if (activeDevice && driver?.traccarDriverId != null) {
      const { syncDeviceDriverLink } = await import('../modules/drivers/driverTraccarSync.js');
      await syncDeviceDriverLink(Number(activeDevice.deviceId), driver.traccarDriverId, false);
    }
  } catch (err) {
    console.warn('[vehicleFleet] driver-device Traccar sync after unassign failed (non-fatal):', err?.message || err);
  }

  return { vehicleId: vid, driver: null };
}

/**
 * Unified config: vehicle row, vehicle_specs, and Traccar `numzFleetConfig` on device attributes.
 * @param {string} vehicleId — UUID
 * @param {object} body — partial updates (name, plateNumber, tankCapacity, fuelType, fuelEfficiency,
 *   fuelConsumptionLPer100km, vehicleType, lowFuelThresholdPct, updateIntervalSec, geofenceEnabled,
 *   geofenceRadiusM, alerts)
 */
export async function updateVehicleMergedConfig(vehicleId, body = {}, auth = null) {
  const vehicle = await Vehicle.findByPk(vehicleId);
  if (!vehicle) {
    const err = new Error('Vehicle not found');
    err.statusCode = 404;
    throw err;
  }
  if (auth) {
    const { canAccessCompany } = await import('./scopeValidationService.js');
    if (!canAccessCompany(auth, vehicle.companyId)) {
      const err = new Error('Vehicle not found');
      err.statusCode = 404;
      throw err;
    }
  }

  const assignment = await DeviceAssignment.findOne({
    where: { vehicleId, isActive: true },
  });

  const wantsVehicleFields = body.name !== undefined || body.plateNumber !== undefined;
  const specKeysTouched = ['tankCapacity', 'fuelEfficiency', 'fuelType', 'fuelConsumptionLPer100km'].some(
    (k) => Object.prototype.hasOwnProperty.call(body, k),
  );
  const wantsSpec = specKeysTouched;
  const fleetPatchKeys = [
    'vehicleType',
    'lowFuelThresholdPct',
    'updateIntervalSec',
    'geofenceEnabled',
    'geofenceRadiusM',
    'alerts',
  ];
  const wantsFleetPatch = fleetPatchKeys.some((k) => Object.prototype.hasOwnProperty.call(body, k));

  if ((wantsSpec || wantsFleetPatch) && !assignment) {
    const err = new Error('Assign a Traccar device before saving fuel or tracking settings');
    err.statusCode = 400;
    throw err;
  }

  if (wantsVehicleFields) {
    await updateVehicle(vehicleId, {
      name: body.name !== undefined ? body.name : vehicle.name,
      plateNumber: body.plateNumber !== undefined ? body.plateNumber : vehicle.plateNumber,
    }, auth);
  }

  if (wantsSpec && assignment) {
    const deviceId = Number(assignment.deviceId);
    const existing = await VehicleSpec.findOne({ where: { deviceId } });
    let fuelEff =
      body.fuelEfficiency != null ? Number(body.fuelEfficiency) : existing?.fuelEfficiency ?? 10;
    if (body.fuelConsumptionLPer100km != null) {
      const l100 = Number(body.fuelConsumptionLPer100km);
      if (l100 > 0) fuelEff = 100 / l100;
    }
    await updateVehicleSpec(deviceId, {
      tankCapacity:
        body.tankCapacity != null ? Number(body.tankCapacity) : existing?.tankCapacity ?? 60,
      fuelEfficiency: fuelEff,
      fuelType:
        body.fuelType != null ? body.fuelType : existing?.fuelType ?? 'Petrol',
    });
  }

  if (wantsFleetPatch && assignment) {
    const deviceId = Number(assignment.deviceId);
    const devices = await getTraccarDevicesByIds([deviceId]);
    const tr = devices[0];
    const devAttrs = parseTraccarAttributesRaw(tr?.attributes);
    const current = parseDeviceFleetConfig(devAttrs);
    const next = mergeFleetConfigFromBody(current, body);
    await upsertTraccarDeviceAttribute(deviceId, 'numzFleetConfig', next);
  }

  return getVehicleMerged(vehicleId, auth);
}

/**
 * Sync Routine Service Traccar schedule and persist config on device attributes.
 */
export async function saveRoutineServiceForVehicle(vehicleId, { intervalKm, startingOdometerKm }, auth = null) {
  const vehicle = await Vehicle.findByPk(vehicleId);
  if (!vehicle) {
    const err = new Error('Vehicle not found');
    err.statusCode = 404;
    throw err;
  }
  if (auth) {
    const { canAccessCompany } = await import('./scopeValidationService.js');
    if (!canAccessCompany(auth, vehicle.companyId)) {
      const err = new Error('Vehicle not found');
      err.statusCode = 404;
      throw err;
    }
  }

  const assignment = await DeviceAssignment.findOne({
    where: { vehicleId, isActive: true },
  });
  if (!assignment) {
    const err = new Error('Assign a Traccar device before configuring Routine Service');
    err.statusCode = 400;
    throw err;
  }

  const deviceId = Number(assignment.deviceId);
  const { upsertRoutineService } = await import('../maintenance/routineServiceTraccarService.js');
  const { maintenanceId } = await upsertRoutineService({
    deviceId,
    intervalKm,
    startingOdometerKm,
  });

  const devices = await getTraccarDevicesByIds([deviceId]);
  const tr = devices[0];
  const devAttrs = parseTraccarAttributesRaw(tr?.attributes);
  const current = parseDeviceFleetConfig(devAttrs);
  const next = {
    ...current,
    routineService: {
      maintenanceId,
      intervalKm: Number(intervalKm),
      startingOdometerKm: Number(startingOdometerKm),
      configuredAt: new Date().toISOString(),
    },
  };
  await upsertTraccarDeviceAttribute(deviceId, 'numzFleetConfig', next);

  return getVehicleMerged(vehicleId, auth);
}

/**
 * Backfills Traccar device label attributes from active assignments and clears
 * stale fleetVehicleId values left on devices after vehicle delete or DB restore.
 * Safe to run at startup.
 */
export async function reconcileDeviceAssignmentLabels() {
  const activeAssignments = await DeviceAssignment.findAll({
    where: { isActive: true },
    attributes: ['vehicleId', 'deviceId'],
  });

  const expectedFleetVehicleIdByDevice = new Map(
    activeAssignments.map((a) => [Number(a.deviceId), String(a.vehicleId)]),
  );

  const vehicleIds = [...new Set(activeAssignments.map((a) => String(a.vehicleId)))];
  const vehicles = vehicleIds.length
    ? await Vehicle.findAll({
        where: { id: { [Op.in]: vehicleIds } },
        attributes: ['id', 'name', 'plateNumber'],
      })
    : [];
  const vehicleById = new Map(vehicles.map((v) => [String(v.id), v]));

  let synced = 0;
  let failed = 0;

  for (const assignment of activeAssignments) {
    const deviceId = Number(assignment.deviceId);
    const vehicleId = String(assignment.vehicleId);
    const vehicle = vehicleById.get(vehicleId);
    if (!Number.isFinite(deviceId) || !vehicle) {
      failed += 1;
      continue;
    }

    try {
      await syncVehicleDeviceLabels(vehicle, deviceId);
      synced += 1;
    } catch {
      failed += 1;
    }
  }

  let cleared = 0;
  try {
    const traccarDevices = await getAllTraccarDevicesWithAttributes();
    for (const device of traccarDevices) {
      const deviceId = Number(device.id);
      if (!Number.isFinite(deviceId)) continue;

      const attrs = parseTraccarAttributesRaw(device.attributes);
      const stored = attrs.fleetVehicleId != null && String(attrs.fleetVehicleId).trim() !== ''
        ? String(attrs.fleetVehicleId)
        : null;
      if (!stored) continue;

      const expected = expectedFleetVehicleIdByDevice.get(deviceId) ?? null;
      if (expected === stored) continue;

      await upsertTraccarDeviceAttribute(deviceId, 'fleetVehicleId', null);
      if (!expected) {
        await upsertTraccarDeviceAttribute(deviceId, 'vehicleName', null);
      }
      cleared += 1;
    }
  } catch (err) {
    console.warn('[vehicle-label-reconcile] stale attribute cleanup skipped:', err?.message || err);
  }

  return {
    total: activeAssignments.length,
    synced,
    failed,
    cleared,
  };
}
