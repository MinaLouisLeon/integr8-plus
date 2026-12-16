import { assertPlatformRoleIsLimited, closeDatabase } from '@integr8/db';
import { buildServices } from '../composition.js';
import { assertProductionReady, loadApiConfig, startupWarnings } from '../config.js';
import { createLogger } from '../http/logger.js';
import { flushSentry, initialiseSentry } from '../observability/sentry.js';
import { runMediaMaintenance } from '../media/maintenance.js';
import { checkCompanyAccounts, runMoves } from '../media/company-moves.js';
import { runMetering } from '../media/metering.js';
import { runAiReconciliation } from '../ai/reconcile.js';
import { runQualificationExpiry } from '../qualifications/expiry.js';
import { runCloseMonths } from '../forms/monthly.js';
import {
  runDeadlineAlerts,
  runMaintenancePlans,
  runMaintenanceRetries,
} from '../maintenance/tasks.js';
import { purgeDueTenants } from '../platform/purge.js';
import { runSyncMaintenance } from '../sync/maintenance.js';
import { buildJobHandlers } from './handlers.js';
import { runMaintenanceSteps } from './maintenance-steps.js';
import { runTableHousekeeping } from './table-housekeeping.js';
import { runYearPartitions } from './year-partitions.js';
import { Worker } from './worker.js';

/**
 * The worker process.
 *
 * A separate process from the API, not a thread inside it. A job that pins a
 * core or leaks memory then degrades background work rather than every request,
 * and the two scale independently — a queue backlog is a reason to add workers,
 * not web containers.
 */
async function main(): Promise<void> {
  const config = loadApiConfig();
  // The same refusal as the API. Without it the worker ran in production on
  // stand-in services the API had refused: with MEDIA_STORAGE=local it gave
  // every company a local storage record, and once R2 was configured those
  // companies could not reach their files at all.
  assertProductionReady(config);
  initialiseSentry(config);
  // The platform connection must be integr8_platform, not the owner: an env
  // file that still names postgres would give this process a superuser.
  if (config.APP_ENV === 'production') {
    await assertPlatformRoleIsLimited();
  }

  const logger = createLogger({
    level: config.APP_ENV === 'test' ? 'error' : 'info',
    service: 'integr8-worker',
    release: config.API_RELEASE,
  });

  // The worker uses the same service graph as the API: a job that sends an
  // invitation should go through the same code an HTTP request does.
  const services = await buildServices({ config });

  const worker = new Worker({ config, logger, handlers: buildJobHandlers(services, config) });

  // PDF documents (ADR-0001 D12): a worker that cannot print says so once, at
  // the start, and every other job runs as before. Documents asked for are
  // marked failed with the same reason.
  const printer = await services.pdf.status();
  if (printer.ok) {
    logger.info('PDF documents can be printed', { renderer: services.pdf.kind });
  } else {
    logger.error('PDF documents cannot be printed', { reason: printer.reason });
  }
  // E-invoicing's settings never stop the worker either; what is wrong is said once.
  for (const problem of services.eta.problems ?? []) {
    logger.warn(`E-invoicing: ${problem}`);
  }
  // Metering runs here, so this is where a missing analytics token matters.
  for (const warning of startupWarnings(config)) {
    logger.warn(warning);
  }

  // Media housekeeping on a timer, alongside the queue. Several workers running
  // it at once is safe: every step is idempotent.
  let stopping = false;
  let maintenanceTimer: NodeJS.Timeout | undefined;
  let maintenanceRun: Promise<void>;
  const maintain = async (): Promise<void> => {
    // Each step on its own: one that fails is logged under its own name and
    // the rest still run (see runMaintenanceSteps).
    await runMaintenanceSteps(
      [
        {
          name: 'Media maintenance',
          run: async () => {
            const report = await runMediaMaintenance({ media: services.media });
            if (report.failures.length > 0) {
              logger.error('Media maintenance had failures', { ...report });
            } else {
              logger.info('Media maintenance finished', { ...report });
            }
          },
        },
        {
          name: 'Sync maintenance',
          run: async () => {
            const sync = await runSyncMaintenance({
              retentionDays: config.SYNC_LOG_RETENTION_DAYS,
            });
            if (sync.failures.length > 0) {
              logger.error('Sync maintenance had failures', { ...sync });
            } else {
              logger.info('Sync maintenance finished', { ...sync });
            }
          },
        },
        {
          // Companies whose cooling-off has passed (P15). On the timer rather
          // than on a queued job, because what has to be reliable is that a due
          // deletion eventually runs — including one whose job row went down
          // with the process that held it.
          name: 'Scheduled deletions',
          run: async () => {
            const purged = await purgeDueTenants({
              media: services.media,
              identity: services.identity,
              logger,
            });
            const done = purged.filter((result) => result.purged).length;
            if (purged.length > 0) {
              logger.info('Scheduled deletions finished', {
                companies: done,
                failed: purged.length - done,
              });
            }
          },
        },
        {
          // Metering (P16). Runs on the same timer but claims its turn in the
          // database, so it happens once a night rather than once a night per
          // worker, and every other tick is a single conditional update that
          // matches nothing.
          name: 'Metering',
          run: async () => {
            const metered = await runMetering({
              media: services.media,
              config,
              logger,
              workerId: worker.id,
            });
            if (metered.sampled > 0 || metered.retired > 0 || metered.failures.length > 0) {
              logger.info('Metering finished', {
                sampled: metered.sampled,
                reconciled: metered.reconciled,
                drifted: metered.drifted.length,
                retired: metered.retired,
                statements: metered.statements,
                failures: metered.failures.length,
              });
            }
          },
        },
        {
          // Files moving to or from a company's own Cloudflare account (P48):
          // a batch per company each minute, claimed in the database so two
          // workers do not copy the same files.
          name: 'Storage moves',
          run: async () => {
            const moved = await runMoves({ media: services.media, logger, workerId: worker.id });
            if (moved.copied > 0 || moved.finished > 0 || moved.failures.length > 0) {
              logger.info('Storage moves turned', {
                moves: moved.moves,
                copied: moved.copied,
                finished: moved.finished,
                failures: moved.failures.length,
              });
            }
          },
        },
        {
          // Companies' own Cloudflare keys, checked once a night (P48 D6).
          name: 'Company storage accounts',
          run: async () => {
            const checked = await checkCompanyAccounts({
              media: services.media,
              email: services.email,
              logger,
              workerId: worker.id,
            });
            if (checked.checked > 0) {
              logger.info('Company storage accounts checked', {
                checked: checked.checked,
                failing: checked.failing.length,
                recovered: checked.recovered,
              });
            }
          },
        },
        {
          // Monthly forms (P49): sheets whose month has ended in their
          // company's time zone are closed as their person, once an hour.
          name: 'Monthly sheets',
          run: async () => {
            const closing = await runCloseMonths({ logger, workerId: worker.id });
            if (closing.closed + closing.failures.length > 0) {
              logger.info('Monthly sheets closed', {
                closed: closing.closed,
                waitingForFiles: closing.waiting,
                failures: closing.failures.length,
              });
            }
          },
        },
        {
          // Certificates expiring or lapsed (P26): warned once each, by email
          // and to the holder's phone. Same timer, same turn-claiming.
          name: 'Qualification expiry',
          run: async () => {
            const expiring = await runQualificationExpiry({
              config,
              logger,
              workerId: worker.id,
              email: services.email,
              push: services.push,
            });
            if (expiring.warned + expiring.lapsed + expiring.failures.length > 0) {
              logger.info('Qualification expiry finished', {
                companies: expiring.companies,
                warned: expiring.warned,
                lapsed: expiring.lapsed,
                passedOver: expiring.passedOver,
                failures: expiring.failures.length,
              });
            }
          },
        },
        {
          // Maintenance plans and contract renewals (P27): jobs made ahead of
          // their due dates, once a day. Same timer, same turn-claiming.
          name: 'Maintenance plans',
          run: async () => {
            const maintenance = await runMaintenancePlans({
              config,
              logger,
              workerId: worker.id,
              email: services.email,
              push: services.push,
            });
            if (
              maintenance.occurrences +
                maintenance.renewalAlerts +
                maintenance.failures.length +
                maintenance.planFailures.length >
              0
            ) {
              logger.info('Maintenance plans finished', {
                companies: maintenance.companies,
                jobsCreated: maintenance.jobsCreated,
                occurrences: maintenance.occurrences,
                skipped: maintenance.skipped,
                renewalAlerts: maintenance.renewalAlerts,
                failures: maintenance.failures.length,
                planFailures: maintenance.planFailures.length,
              });
            }
          },
        },
        {
          // A plan that failed is tried again alone on every tick, not the next
          // day, until it succeeds or has failed five times in a row (0063).
          name: 'Maintenance plan retries',
          run: async () => {
            const retried = await runMaintenanceRetries({
              config,
              logger,
              workerId: worker.id,
            });
            if (retried.occurrences + retried.planFailures.length + retried.failures.length > 0) {
              logger.info('Maintenance plan retries finished', {
                companies: retried.companies,
                jobsCreated: retried.jobsCreated,
                occurrences: retried.occurrences,
                planFailures: retried.planFailures.length,
                failures: retried.failures.length,
              });
            }
          },
        },
        {
          // Response deadlines (P27): misses recorded and announced, warnings
          // sent, on every tick at most every ten minutes.
          name: 'Deadline alerts',
          run: async () => {
            const deadlines = await runDeadlineAlerts({
              config,
              logger,
              workerId: worker.id,
              email: services.email,
              push: services.push,
            });
            if (deadlines.warned + deadlines.missed + deadlines.failures.length > 0) {
              logger.info('Deadline alerts finished', {
                companies: deadlines.companies,
                warned: deadlines.warned,
                missed: deadlines.missed,
                failures: deadlines.failures.length,
              });
            }
          },
        },
        {
          // The assistant (docs/ai): slots held by requests that never settled,
          // proposals nobody confirmed, chats past their retention.
          name: 'Assistant reconciliation',
          run: async () => {
            const assistant = await runAiReconciliation({ config, logger, workerId: worker.id });
            if (
              assistant.reconciled > 0 ||
              assistant.expiredProposals > 0 ||
              assistant.sweptConversations > 0 ||
              assistant.failures.length > 0
            ) {
              logger.info('Assistant reconciliation finished', {
                reconciled: assistant.reconciled,
                charged: assistant.charged,
                released: assistant.released,
                expiredProposals: assistant.expiredProposals,
                sweptConversations: assistant.sweptConversations,
                failures: assistant.failures.length,
              });
            }
          },
        },
        {
          // Rate-limit counters, spent idempotency records and old login
          // attempts, which nothing else deletes. Once a night, same
          // turn-claiming; it logs only when it removed something.
          name: 'Table housekeeping',
          run: async () => {
            await runTableHousekeeping({ logger, workerId: worker.id });
          },
        },
        {
          // Next year's partitions of the tables split by year (P41), made
          // long before they are needed. Logs only when it made one.
          name: 'Year partitions',
          run: async () => {
            await runYearPartitions({ logger, workerId: worker.id });
          },
        },
      ],
      logger,
    );
    if (!stopping) {
      maintenanceTimer = setTimeout(() => {
        maintenanceRun = maintain();
      }, config.MEDIA_MAINTENANCE_INTERVAL_SECONDS * 1000);
    }
  };
  maintenanceRun = maintain();

  const shutdown = (signal: string): void => {
    logger.info('Worker shutting down', { signal });
    stopping = true;
    clearTimeout(maintenanceTimer);
    worker.stop();
  };

  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });

  // `run` returns once `stop` has been called and the batch in flight has
  // finished, so a deploy never kills a job halfway.
  await worker.run();
  await maintenanceRun;
  await services.pdf.close();
  await closeDatabase();
  await flushSentry();
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error);
  process.exitCode = 1;
});
