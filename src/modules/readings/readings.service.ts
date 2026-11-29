import type {
  CursorPage,
  PageQuery,
  Paginated,
} from '@darmawanweb/ais-its-contracts/api';
import {
  IsoDateTimeSchema,
  pageOffset,
  toPaginated,
} from '@darmawanweb/ais-its-contracts/api';
import { InjectConfig, ValidationFailedError } from '@darmawanweb/ais-its-nest';
import {
  type AuditRequest,
  AuditService,
} from '@darmawanweb/ais-its-nest/audit';
import type {
  ApiKeyPrincipal,
  Principal,
} from '@darmawanweb/ais-its-nest/auth';
import { sanitizeError } from '@darmawanweb/ais-its-nest/db';
import {
  cursorPage,
  decodeQueryCursor,
  resolveQueryTimeRange,
} from '@darmawanweb/ais-its-nest/http';
import { Inject, Injectable, Logger } from '@nestjs/common';
import * as z from 'zod';

import { CLOCK, type Clock } from '../../common/clock.js';
import { settledWithin } from '../../common/deadline.js';
import {
  DeviceInactiveError,
  DeviceVesselMismatchError,
  type ReadingConflict,
  ReadingConflictError,
} from '../../common/errors.js';
import { type Config, readingLimitsOf } from '../../config.js';
import {
  addTotals,
  EMPTY_TOTALS,
  FUEL_BUCKETS,
  type FuelBucket,
  planSummaryPieces,
  SERIES_RANGES,
  SUMMARY_RANGE,
} from '../../domain/fuel-aggregation.js';
import {
  batchViolations,
  type FuelReadingInput,
  type FuelReadingSource,
  readingKey,
  type ReadingLimits,
  type UserReadingSource,
} from '../../domain/fuel-reading.js';
import { isTelemetryActive } from '../../domain/telemetry-status.js';
import type { Device } from '../devices/device.js';
import { DevicesService } from '../devices/devices.service.js';
import {
  tenantScopeOf,
  VesselAccessService,
} from '../vessels/vessel-access.service.js';
import type { Vessel } from '../vessels/vessel.js';
import type { TelemetryStatus } from './dto/status.dto.js';
import type { FuelSummary } from './dto/summary.dto.js';
import type { TelemetryVessel } from './dto/telemetry-vessel.dto.js';
import type { IngestOutcome, NewReading } from './reading.js';
import { ReadingIngestService } from './reading-ingest.service.js';
import {
  ReadingsRepository,
  SERIES_ORDERS,
  type SeriesOrder,
  type SeriesPoint,
} from './readings.repository.js';

/**
 * Position of a series page: the bucket, the order (absent in cursors of
 * 0.1, which were all ascending) and the time of its last point.
 */
const SeriesCursorSchema = z.object({
  b: z.enum(FUEL_BUCKETS),
  o: z.enum(SERIES_ORDERS).optional(),
  t: IsoDateTimeSchema,
});

/** Points per query of a CSV export (keyset batches, never one long statement). */
export const SERIES_EXPORT_BATCH_SIZE = 5000;

/** A time range query (`from` / `to` ISO-8601, optional). */
export interface TimeRangeInput {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

/** The range of a fuel series (pages and exports). */
export interface SeriesRangeInput extends TimeRangeInput {
  readonly bucket: FuelBucket;
}

/** A page query of a fuel series. */
export interface SeriesPageInput extends SeriesRangeInput {
  readonly order: SeriesOrder;
  readonly cursor?: string | undefined;
  readonly limit: number;
}

/**
 * A validated export of a vessel's fuel series: the resolved range and the
 * points in ascending time order, fetched in batches as they are consumed.
 */
export interface SeriesExport {
  readonly mmsi: number;
  readonly bucket: FuelBucket;
  readonly from: Date;
  readonly to: Date;
  readonly batches: AsyncIterable<readonly SeriesPoint[]>;
}

/** Provenance of a batch posted over REST. */
interface Attribution {
  readonly source: FuelReadingSource;
  /** The device the readings are attributed to (source `device`) and its vessel, else `null`. */
  readonly device: Pick<Device, 'id' | 'mmsi'> | null;
}

/**
 * REST use cases of fuel readings: ingestion by API keys (`telemetry:ingest`)
 * and users (`telemetry:write`) with validation, device attribution and
 * tenancy; series, summaries, status and the per-vessel overview
 * (`telemetry:read`). Tenancy always comes from the FLEET projection.
 */
@Injectable()
export class ReadingsService {
  private readonly logger = new Logger(ReadingsService.name);
  private readonly limits: ReadingLimits;

  constructor(
    private readonly repository: ReadingsRepository,
    private readonly ingestion: ReadingIngestService,
    private readonly vessels: VesselAccessService,
    private readonly devices: DevicesService,
    private readonly audit: AuditService,
    @InjectConfig() private readonly config: Config,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    this.limits = readingLimitsOf(config);
  }

  /**
   * Validates, attributes and stores a batch posted over REST; everything
   * is checked before anything is stored (all or nothing). After the commit
   * the readings are published and, for users, the audit records written,
   * concurrently: while NATS stalls the request waits at most
   * `TELEMETRY_PUBLISH_TIMEOUT_MS` for both.
   *
   * @throws {ValidationFailedError} `400` with `<index>.<field>` errors for implausible readings.
   * @throws {DeviceInactiveError} `403` for the key of an inactive device.
   * @throws {DeviceVesselMismatchError} `403` when a device key reports another vessel.
   * @throws {VesselNotFoundError} `404` for MMSIs that are not vessels of the fleet.
   * @throws {VesselAccessDeniedError} `403` for vessels of another organization.
   * @throws {ReadingConflictError} `409` when a vessel has a different reading at one of the times.
   */
  async ingest(
    readings: readonly FuelReadingInput[],
    principal: Principal,
    requestedSource: UserReadingSource | undefined,
    request?: AuditRequest,
  ): Promise<IngestOutcome> {
    const now = this.clock.now();
    const violations = batchViolations(readings, this.limits, now);
    if (violations.length > 0) {
      throw new ValidationFailedError(
        violations.map((violation) => ({
          field: `${violation.index}.${violation.field}`,
          message: violation.message,
          code: violation.code,
        })),
      );
    }

    const attribution =
      principal.kind === 'api_key'
        ? await this.attributeApiKey(principal, readings, requestedSource)
        : { source: requestedSource ?? 'manual', device: null };
    const vessels = await this.vessels.accessible(
      readings.map((reading) => reading.mmsi),
      principal,
    );
    const outcome = await this.ingestion.store(
      {
        readings,
        source: attribution.source,
        deviceId: attribution.device?.id ?? null,
      },
      'reject',
    );
    if (outcome.rejected) {
      throw new ReadingConflictError(conflictsOf(readings, outcome.conflicts));
    }

    if (attribution.device !== null)
      await this.devices.markSeen(attribution.device, now, outcome.latest);
    const [published] = await Promise.all([
      this.ingestion.publish(outcome.stored),
      principal.kind === 'user'
        ? this.auditManualEntry(
            readings,
            vessels,
            attribution.source,
            principal,
            request,
          )
        : undefined,
    ]);
    return {
      received: outcome.received,
      accepted: outcome.stored.length,
      duplicates: outcome.duplicates,
      published,
    };
  }

  /**
   * One page of a vessel's readings or bucket sums in time order: oldest
   * first (`asc`) or newest first (`desc`).
   */
  async series(
    mmsi: number,
    query: SeriesPageInput,
    principal: Principal,
  ): Promise<CursorPage<SeriesPoint>> {
    await this.vessels.accessibleOne(mmsi, principal);
    const { from, to } = this.seriesRange(query);
    const cursor = decodeQueryCursor(query, SeriesCursorSchema);
    const cursorOrder = cursor?.o ?? 'asc';
    if (
      cursor !== undefined &&
      (cursor.b !== query.bucket || cursorOrder !== query.order)
    ) {
      throw new ValidationFailedError([
        {
          field: 'cursor',
          message: `the cursor belongs to bucket=${cursor.b}&order=${cursorOrder}`,
          code: 'isCursor',
        },
      ]);
    }
    const rows = await this.repository.series({
      mmsi,
      bucket: query.bucket,
      from,
      to,
      order: query.order,
      after: cursor === undefined ? undefined : new Date(cursor.t),
      limit: query.limit + 1,
    });
    return cursorPage(rows, query.limit, (last) => ({
      b: query.bucket,
      o: query.order,
      t: last.time.toISOString(),
    }));
  }

  /**
   * Validates an export of a vessel's series (tenancy, the range limits of
   * the bucket) and reads its first batch, so that every error of the
   * request surfaces before the first byte is sent; the further batches are
   * read as the consumer pulls them (keyset pagination by time, one short
   * statement per {@link SERIES_EXPORT_BATCH_SIZE} points).
   */
  async exportSeries(
    mmsi: number,
    query: SeriesRangeInput,
    principal: Principal,
  ): Promise<SeriesExport> {
    await this.vessels.accessibleOne(mmsi, principal);
    const { from, to } = this.seriesRange(query);
    const batch = (after: Date | undefined) =>
      this.repository.series({
        mmsi,
        bucket: query.bucket,
        from,
        to,
        order: 'asc',
        after,
        limit: SERIES_EXPORT_BATCH_SIZE,
      });
    const first = await batch(undefined);
    return {
      mmsi,
      bucket: query.bucket,
      from,
      to,
      batches: this.exportBatches(mmsi, first, batch),
    };
  }

  /**
   * Totals of a vessel's readings with `time` in `[from, to)`: whole UTC
   * days from `fuel_daily`, whole hours from `fuel_hourly`, edges from the
   * raw readings (exactly the sum over the raw readings).
   */
  async summary(
    mmsi: number,
    query: TimeRangeInput,
    principal: Principal,
  ): Promise<FuelSummary> {
    await this.vessels.accessibleOne(mmsi, principal);
    const { from, to } = resolveQueryTimeRange(query, {
      defaultDurationMs: SUMMARY_RANGE.defaultMs,
      maxDurationMs: SUMMARY_RANGE.maxMs,
      now: this.clock.now(),
    });
    const totals = await this.repository.pieceTotals(
      mmsi,
      planSummaryPieces(from, to),
    );
    return { mmsi, from, to, ...totals.reduce(addTotals, EMPTY_TOTALS) };
  }

  /** Whether the vessel's telemetry is active and its newest reading. */
  async status(mmsi: number, principal: Principal): Promise<TelemetryStatus> {
    await this.vessels.accessibleOne(mmsi, principal);
    const lastReading = (await this.repository.latest(mmsi)) ?? null;
    return {
      mmsi,
      active: this.isActive(lastReading?.time ?? null),
      activeWindowMin: this.config.TELEMETRY_ACTIVE_WINDOW_MIN,
      lastReading,
    };
  }

  /** The principal's vessels with their newest reading, active flag and devices. */
  async vesselOverview(
    page: PageQuery,
    principal: Principal,
  ): Promise<Paginated<TelemetryVessel>> {
    const { rows, total } = await this.repository.vesselOverview(
      tenantScopeOf(principal),
      {
        offset: pageOffset(page),
        limit: page.pageSize,
      },
    );
    return toPaginated(
      rows.map((row) => ({ ...row, active: this.isActive(row.lastReadingAt) })),
      page,
      total,
    );
  }

  /**
   * The batches of an export: `first`, then one query after the last point
   * of each full batch, until a batch comes back short. A failure while the
   * response streams cannot become a problem response any more: it is logged
   * without bound values and ends the stream with the sanitized error (the
   * connection is aborted, so the client never takes a cut file as complete).
   */
  private async *exportBatches(
    mmsi: number,
    first: readonly SeriesPoint[],
    next: (after: Date) => Promise<readonly SeriesPoint[]>,
  ): AsyncGenerator<readonly SeriesPoint[]> {
    let batch = first;
    try {
      for (;;) {
        if (batch.length > 0) yield batch;
        const last = batch.at(-1);
        if (batch.length < SERIES_EXPORT_BATCH_SIZE || last === undefined)
          return;
        batch = await next(last.time);
      }
    } catch (error) {
      const sanitized = sanitizeError(error);
      this.logger.warn(
        { err: sanitized, mmsi },
        'Fuel series export failed while streaming; the download is aborted',
      );
      throw sanitized;
    }
  }

  /** `[from, to)` of a series query with the defaults and limits of its bucket. */
  private seriesRange(query: SeriesRangeInput): { from: Date; to: Date } {
    const range = SERIES_RANGES[query.bucket];
    return resolveQueryTimeRange(query, {
      defaultDurationMs: range.defaultMs,
      maxDurationMs: range.maxMs,
      now: this.clock.now(),
    });
  }

  private isActive(lastReadingAt: Date | null): boolean {
    return isTelemetryActive(
      lastReadingAt,
      this.clock.now(),
      this.config.TELEMETRY_ACTIVE_WINDOW_MIN,
    );
  }

  /**
   * API keys: readings of the key of a registered device are attributed to
   * it (source `device`), which must be active and report its own vessel;
   * other keys post as `api`. Only users choose a source.
   */
  private async attributeApiKey(
    principal: ApiKeyPrincipal,
    readings: readonly FuelReadingInput[],
    requestedSource: UserReadingSource | undefined,
  ): Promise<Attribution> {
    if (requestedSource !== undefined) {
      throw new ValidationFailedError([
        {
          field: 'source',
          message:
            'only signed-in users choose the source; API keys are attributed automatically',
          code: 'forbidden',
        },
      ]);
    }
    const device = await this.devices.deviceOfApiKey(principal);
    if (device === undefined) return { source: 'api', device: null };
    if (device.status !== 'active') throw new DeviceInactiveError(device.id);
    const foreign = [
      ...new Set(
        readings
          .map((reading) => reading.mmsi)
          .filter((mmsi) => mmsi !== device.mmsi),
      ),
    ];
    if (foreign.length > 0)
      throw new DeviceVesselMismatchError(device.id, device.mmsi, foreign);
    return { source: 'device', device };
  }

  /**
   * One audit record per vessel for readings entered by a user, published
   * concurrently. Waits at most `TELEMETRY_PUBLISH_TIMEOUT_MS` (the kit's
   * audit publish has its own, longer JetStream timeout): records still
   * pending then complete in the background, and failures are counted in
   * `aisits_audit_failures_total` by the kit (audit is best effort).
   */
  private async auditManualEntry(
    readings: readonly FuelReadingInput[],
    vessels: ReadonlyMap<number, Vessel>,
    source: FuelReadingSource,
    principal: Principal,
    request: AuditRequest | undefined,
  ): Promise<void> {
    const counts = new Map<number, number>();
    for (const reading of readings)
      counts.set(reading.mmsi, (counts.get(reading.mmsi) ?? 0) + 1);
    const records = Promise.all(
      [...counts].map(([mmsi, count]) => {
        const vessel = vessels.get(mmsi);
        return this.audit.record(
          {
            action: 'fuel_reading.create',
            targetType: 'vessel',
            targetId: vessel?.vesselId ?? null,
            orgId: vessel?.orgId ?? null,
            meta: { mmsi, readings: count, source },
            // The vessel's name where the projection knows it.
            ...(vessel === undefined
              ? {}
              : { labels: { targetLabel: vessel.name } }),
          },
          principal,
          request,
        );
      }),
    );
    const timeoutMs = this.config.TELEMETRY_PUBLISH_TIMEOUT_MS;
    if (!(await settledWithin(records, timeoutMs))) {
      this.logger.warn(
        { vessels: counts.size },
        `Audit records of the readings still pending after ${timeoutMs} ms; answering without waiting for them`,
      );
    }
  }
}

/**
 * The request indexes of the conflicting readings: every reading of the
 * request with a conflicting key (exact repeats of a key share its fate).
 */
function conflictsOf(
  readings: readonly FuelReadingInput[],
  conflicts: readonly NewReading[],
): ReadingConflict[] {
  const keys = new Set(conflicts.map(readingKey));
  return readings.flatMap((reading, index) =>
    keys.has(readingKey(reading))
      ? [{ index, mmsi: reading.mmsi, time: reading.time }]
      : [],
  );
}
