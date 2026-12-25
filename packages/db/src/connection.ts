import { PublicAssetTagsLookup } from './repositories/public-asset-tags.js';
import { type TenantId, toTenantId } from '@integr8/core';
import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';
import {
  type DatabaseConfig,
  loadDatabaseConfig,
  requireAdminConnectionString,
  requireAuthConnectionString,
  requirePlatformConnectionString,
} from './config.js';
import { AuditLogRepository } from './repositories/audit-log.js';
import { AuthMembershipsRepository } from './repositories/auth-memberships.js';
import { IdempotencyRepository } from './repositories/idempotency.js';
import { ImpersonationRepository } from './repositories/impersonation.js';
import {
  type ClaimedJob,
  claimJobs,
  type CompleteJobOptions,
  completeJob,
  type FailJobOptions,
  failJob,
  JobsRepository,
} from './repositories/jobs.js';
import { FormTemplatesReader, FormTemplatesWriter } from './repositories/form-templates.js';
import { FormsRepository } from './repositories/forms.js';
import { AttachmentsRepository } from './repositories/attachments.js';
import { CrmActivitiesRepository } from './repositories/crm-activities.js';
import { CrmLeadsRepository } from './repositories/crm-leads.js';
import { CrmOpportunitiesRepository } from './repositories/crm-opportunities.js';
import { CrmPipelinesRepository } from './repositories/crm-pipelines.js';
import { CrmReportsRepository } from './repositories/crm-reports.js';
import { InventoryCatalogueRepository } from './repositories/inventory-catalogue.js';
import { InventoryMaterialsRepository } from './repositories/inventory-materials.js';
import { InventoryPurchasingRepository } from './repositories/inventory-purchasing.js';
import { InventoryStockRepository } from './repositories/inventory-stock.js';
import { FinanceInvoicesRepository } from './repositories/finance-invoices.js';
import { FinancePaymentsRepository } from './repositories/finance-payments.js';
import { AssetsRepository } from './repositories/assets.js';
import { EtaRepository } from './repositories/e-invoicing.js';
import {
  DocumentsRepository,
  DocumentTemplatesRepository,
  PublicDocumentsLookup,
  WebsiteKeysRepository,
} from './repositories/documents.js';
import { HousekeepingRepository } from './repositories/housekeeping.js';
import { TestOutboxRepository } from './repositories/test-outbox.js';
import { LedgerRepository } from './repositories/ledger.js';
import { LedgerReportsRepository } from './repositories/ledger-reports.js';
import { MemberGrantsRepository } from './repositories/member-grants.js';
import { HrEmployeesRepository } from './repositories/hr-employees.js';
import { FormActionsRepository } from './repositories/form-actions.js';
import { HrExpensesRepository } from './repositories/hr-expenses.js';
import { ExpenseMonthsRepository } from './repositories/expense-months.js';
import { HrPayrollRepository } from './repositories/hr-payroll.js';
import { ManufacturingRepository } from './repositories/manufacturing.js';
import { CustomerTimelineRepository } from './repositories/customer-timeline.js';
import { AnalyticsRepository } from './repositories/analytics.js';
import { TenantRolesRepository } from './repositories/tenant-roles.js';
import { InventoryLotsRepository } from './repositories/inventory-lots.js';
import { SupplierPricesRepository } from './repositories/supplier-prices.js';
import { InventoryReplenishmentRepository } from './repositories/inventory-replenishment.js';
import { SalesDeliveriesRepository } from './repositories/sales-deliveries.js';
import { WorkOrderPurchasesRepository } from './repositories/work-order-purchases.js';
import { SalesOrdersRepository } from './repositories/sales-orders.js';
import { PublicQuotesLookup, SalesQuotesRepository } from './repositories/sales-quotes.js';
import { CustomersRepository } from './repositories/customers.js';
import { FilesRepository } from './repositories/files.js';
import { ImportsRepository } from './repositories/imports.js';
import { PushDevicesRepository } from './repositories/push-devices.js';
import { ShiftsRepository } from './repositories/shifts.js';
import { SyncRepository } from './repositories/sync.js';
import { JobTypesRepository } from './repositories/job-types.js';
import { SavedViewsRepository } from './repositories/saved-views.js';
import { SitesRepository } from './repositories/sites.js';
import { WorkOrdersRepository } from './repositories/work-orders.js';
import { WorkOrderVisitsRepository } from './repositories/work-order-visits.js';
import { QualificationsRepository } from './repositories/qualifications.js';
import { ContractsRepository } from './repositories/contracts.js';
import { MaintenanceRepository } from './repositories/maintenance.js';
import { DeadlinesRepository } from './repositories/deadlines.js';
import { StorageRegistry } from './repositories/storage-registry.js';
import { SubmissionsRepository } from './repositories/submissions.js';
import { InvitationsRepository } from './repositories/invitations.js';
import { LoginSecurityRepository } from './repositories/login-security.js';
import { OfflineGrantsRepository } from './repositories/offline-grants.js';
import { RateLimitRepository } from './repositories/rate-limits.js';
import { SessionsRepository } from './repositories/sessions.js';
import { PlatformAuditRepository } from './repositories/platform-audit.js';
import { PlatformSessionsRepository } from './repositories/platform-sessions.js';
import {
  FeatureFlagsReader,
  PlatformSettingsRepository,
} from './repositories/platform-settings.js';
import { PlatformUsersRepository } from './repositories/platform-users.js';
import {
  PlatformHealthRepository,
  PlatformInsightsRepository,
} from './repositories/platform-insights.js';
import { BillingRepository, TenantSubscriptionReader } from './repositories/billing.js';
import { DemoDataRepository } from './repositories/demo-data.js';
import { AiUsageRepository } from './repositories/ai-usage.js';
import { AiConversationsRepository } from './repositories/ai-conversations.js';
import { AiActionsRepository } from './repositories/ai-actions.js';
import { AiMemberLimitsRepository } from './repositories/ai-member-limits.js';
import { AiPlatformRepository } from './repositories/ai-platform.js';
import { TenantSettingsRepository, TenantSettingsWriter } from './repositories/tenant-settings.js';
import {
  StorageMeteringRepository,
  TenantStorageHistory,
} from './repositories/storage-metering.js';
import { TenantDataExportRepository } from './repositories/tenant-data-export.js';
import { TenantLifecycleRepository } from './repositories/tenant-lifecycle.js';
import { IdentityDeletionsRepository } from './repositories/identity-deletions.js';
import { TenantsRepository } from './repositories/tenants.js';
import type { TenantScope } from './repositories/tenant-scope.js';
import { TenantUsersRepository } from './repositories/tenant-users.js';
import { TENANT_SCOPED_TABLES, type Database } from './schema.js';
import { TenantGuardPlugin } from './tenant-guard.js';
import { WarmLruCache } from './warm-lru.js';

const { Pool } = pg;

/**
 * Connection management and the tenant seam.
 *
 * `getTenantDataSource(tenantId)` is the single door onto tenant data. Today
 * every tenant gets a handle onto one shared pool against one shared Supabase
 * database. P35 sells an enterprise tier where a company gets its own database;
 * when that lands, this function returns a data source backed by that
 * company's pool and nothing above it changes. Building the seam now costs a
 * function; retrofitting it later costs every call site.
 */

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

/**
 * A transaction acting for exactly one tenant.
 *
 * The `app.tenant_id` GUC is set for its lifetime, so RLS is armed, and the
 * repositories hanging off it inject `tenant_id` into every statement.
 */
export interface TenantTransaction {
  readonly tenantId: TenantId;
  readonly tenantUsers: TenantUsersRepository;
  readonly auditLog: AuditLogRepository;
  readonly sessions: SessionsRepository;
  readonly invitations: InvitationsRepository;
  readonly impersonation: ImpersonationRepository;
  readonly offlineGrants: OfflineGrantsRepository;
  readonly idempotency: IdempotencyRepository;
  readonly jobs: JobsRepository;
  readonly forms: FormsRepository;
  readonly submissions: SubmissionsRepository;
  readonly files: FilesRepository;
  readonly customers: CustomersRepository;
  /** Prospects, before they are customers (CRM phase C1). */
  readonly crmLeads: CrmLeadsRepository;
  readonly crmPipelines: CrmPipelinesRepository;
  readonly crmOpportunities: CrmOpportunitiesRepository;
  readonly crmActivities: CrmActivitiesRepository;
  readonly crmReports: CrmReportsRepository;
  readonly inventoryCatalogue: InventoryCatalogueRepository;
  readonly inventoryStock: InventoryStockRepository;
  readonly inventoryPurchasing: InventoryPurchasingRepository;
  readonly inventoryMaterials: InventoryMaterialsRepository;
  readonly salesQuotes: SalesQuotesRepository;
  readonly salesOrders: SalesOrdersRepository;
  readonly financeInvoices: FinanceInvoicesRepository;
  readonly financePayments: FinancePaymentsRepository;
  readonly assets: AssetsRepository;
  /** A form's PDF templates (documents ADR-0001). */
  readonly documentTemplates: DocumentTemplatesRepository;
  /** PDFs made from submissions, their fields and their links. */
  readonly documents: DocumentsRepository;
  /** Egyptian e-invoicing: settings, codes, ETA documents, attempts, signing (ADR-0014). */
  readonly eta: EtaRepository;
  readonly ledger: LedgerRepository;
  readonly ledgerReports: LedgerReportsRepository;
  readonly memberGrants: MemberGrantsRepository;
  readonly hrEmployees: HrEmployeesRepository;
  readonly hrExpenses: HrExpensesRepository;
  /** Closed months of expense claims and their kept exports (0025). */
  readonly expenseMonths: ExpenseMonthsRepository;
  /** What submitted forms' actions did: follow-up links and outcomes (P40). */
  readonly formActions: FormActionsRepository;
  readonly hrPayroll: HrPayrollRepository;
  readonly manufacturing: ManufacturingRepository;
  readonly customerTimeline: CustomerTimelineRepository;
  readonly analytics: AnalyticsRepository;
  readonly tenantRoles: TenantRolesRepository;
  readonly inventoryLots: InventoryLotsRepository;
  readonly supplierPrices: SupplierPricesRepository;
  readonly inventoryReplenishment: InventoryReplenishmentRepository;
  readonly salesDeliveries: SalesDeliveriesRepository;
  readonly workOrderPurchases: WorkOrderPurchasesRepository;
  readonly sites: SitesRepository;
  readonly jobTypes: JobTypesRepository;
  readonly workOrders: WorkOrdersRepository;
  readonly visits: WorkOrderVisitsRepository;
  /** Skills and certificates, and what jobs need (P26). */
  readonly qualifications: QualificationsRepository;
  /** Service contracts and each job's coverage (P27). */
  readonly contracts: ContractsRepository;
  /** Maintenance plans and the jobs they make (P27). */
  readonly maintenance: MaintenanceRepository;
  /** Response deadlines: the rules and each job's (P27). */
  readonly deadlines: DeadlinesRepository;
  readonly attachments: AttachmentsRepository;
  readonly savedViews: SavedViewsRepository;
  readonly imports: ImportsRepository;
  readonly sync: SyncRepository;
  readonly shifts: ShiftsRepository;
  readonly pushDevices: PushDevicesRepository;
  /** The global template library. Read-only: the runtime role holds select and nothing else. */
  readonly formTemplates: FormTemplatesReader;
  /** The features this company has, resolved against their defaults (P15). */
  readonly featureFlags: FeatureFlagsReader;
  /** Everything this company has, for an export or a data request (P15). */
  readonly dataExport: TenantDataExportRepository;
  /** The company's own storage history, the same numbers the platform sees (P16). */
  readonly storageHistory: TenantStorageHistory;
  /** What this company is paying for. Select-only for the runtime role (P17). */
  readonly subscription: TenantSubscriptionReader;
  /** How this company works: branding, timezone, currency, hours (P18). */
  readonly settings: TenantSettingsRepository;
  /** Sample data, labelled so it can be taken away in one action (P18). */
  readonly demo: DemoDataRepository;
  /** Admitting and charging assistant messages (docs/ai; ADR-0001). */
  readonly aiUsage: AiUsageRepository;
  /** A member's private chats with the assistant. */
  readonly aiConversations: AiConversationsRepository;
  /** Actions the assistant prepared, awaiting the member's confirmation. */
  readonly aiActions: AiActionsRepository;
  /** Members' shares of the company's allowance, and their dollar caps (ADR-0002). */
  readonly aiMemberLimits: AiMemberLimitsRepository;
}

/**
 * The same transaction, plus the Kysely handle underneath it.
 *
 * Not exported from the package. Callers outside `@integr8/db` get
 * {@link TenantTransaction}, which has repositories and no way to reach the
 * query builder — so "use a repository" is the only option rather than the
 * recommended one.
 */
export interface InternalTenantTransaction extends TenantTransaction {
  readonly trx: Transaction<Database>;
}

export interface TenantDataSource {
  readonly tenantId: TenantId;
  /**
   * Runs `fn` inside a transaction scoped to this tenant.
   *
   * Every tenant read and write goes through here. The scoping is
   * transaction-local (`set_config(..., true)`) because Supavisor runs in
   * transaction mode: a session-level setting would outlive the transaction and
   * be inherited by whichever tenant got the connection next.
   */
  transaction: <T>(fn: (tx: TenantTransaction) => Promise<T>) => Promise<T>;
}

/**
 * Claiming and finishing background jobs, across every company.
 *
 * The one queue operation that cannot be tenant-scoped: a worker polls for
 * whatever work exists, and "whatever exists" spans companies. Each job it
 * claims is then executed inside a tenant transaction for that job's own
 * `tenant_id`, so the privilege stops at the claim.
 */
export interface PlatformJobQueue {
  claim: (options: {
    workerId: string;
    limit?: number;
    leaseMs?: number;
    now?: Date;
  }) => Promise<ClaimedJob[]>;
  /** False when the job is no longer this worker's; see `completeJob`. */
  complete: (jobId: string, options?: CompleteJobOptions) => Promise<boolean>;
  fail: (jobId: string, options: FailJobOptions) => Promise<'retrying' | 'dead' | 'lost'>;
}

/** The platform connection. RLS does not apply — see {@link getPlatformDataSource}. */
export interface PlatformDataSource {
  readonly tenants: TenantsRepository;
  readonly platformUsers: PlatformUsersRepository;
  readonly jobs: PlatformJobQueue;
  /** The global template library, as the dashboard manages it. */
  readonly formTemplates: FormTemplatesWriter;
  /** Which bucket each company has, and removing a company's media records. */
  readonly storage: StorageRegistry;
  /** Signed-in super admins (P15). */
  readonly platformSessions: PlatformSessionsRepository;
  /** What a super admin did, append-only and tenant-less (P15). */
  readonly platformAudit: PlatformAuditRepository;
  /** Feature flags and announcements, as the platform writes them (P15). */
  readonly settings: PlatformSettingsRepository;
  /** Exporting a company, and the scheduled purge of one (P15). */
  readonly lifecycle: TenantLifecycleRepository;
  /** Sign-in accounts to delete from Auth after a purge, retried until done (P36). */
  readonly identityDeletions: IdentityDeletionsRepository;
  /** Cross-company questions: which app versions are in the field, what is failing (P15). */
  readonly insights: PlatformInsightsRepository;
  /** Sync trouble and failing background work across every company (P19). */
  readonly health: PlatformHealthRepository;
  /** Allowances, daily samples and the audit against Cloudflare (P16). */
  readonly metering: StorageMeteringRepository;
  /** Subscriptions, and what the billing provider has told us (P17). */
  readonly billing: BillingRepository;
  /** Creates a company's settings row when the company is made (P18). */
  readonly tenantSettings: TenantSettingsWriter;
  /** Which company a quote's customer link belongs to (CRM/ERP plan, S1; ADR-0006). */
  readonly publicQuotes: PublicQuotesLookup;
  /** Which company a document's QR code belongs to (documents ADR-0001 D7). */
  readonly publicDocuments: PublicDocumentsLookup;
  /** Which company a printed asset tag belongs to (P42), for its public page. */
  readonly publicAssetTags: PublicAssetTagsLookup;
  /** Company websites' keys for the document lookup (D10, D11). */
  readonly websiteKeys: WebsiteKeysRepository;
  /** The worker's nightly delete of spent rate-limit counters, idempotency records and old login attempts. */
  readonly housekeeping: HousekeepingRepository;
  /** The assistant's plan policies, company overrides, help library, budget and usage report (docs/ai; ADR-0001). */
  readonly ai: AiPlatformRepository;
  /** What test companies would have emailed or pushed (0077). */
  readonly testOutbox: TestOutboxRepository;
}

/**
 * The pre-authentication connection.
 *
 * Sign-in has to do two things before any company is known: decide whether this
 * address is locked out, and find which companies the identity belongs to.
 * Neither question has a tenant to scope by, so neither can be asked over the
 * tenant connection — and giving the tenant runtime role a cross-tenant read
 * would undo the thing P02 spent its whole phase establishing.
 *
 * `integr8_auth` reaches `login_attempts`, `account_locks` and the
 * `auth_memberships` view. Nothing else, checked at startup by
 * {@link assertAuthRoleIsNarrow} and again in the schema-invariant suite.
 */
export interface AuthDataSource {
  readonly loginSecurity: LoginSecurityRepository;
  readonly memberships: AuthMembershipsRepository;
  readonly rateLimits: RateLimitRepository;
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

interface DatabaseState {
  config: DatabaseConfig;
  appPool?: pg.Pool | undefined;
  appDb?: Promise<Kysely<Database>> | undefined;
  adminPool?: pg.Pool | undefined;
  adminDb?: Kysely<Database> | undefined;
  ownerPool?: pg.Pool | undefined;
  ownerDb?: Kysely<Database> | undefined;
  authPool?: pg.Pool | undefined;
  authDb?: Promise<Kysely<Database>> | undefined;
  tenants: WarmLruCache<TenantId, TenantDataSource>;
}

let state: DatabaseState | undefined;

/**
 * Configures the database layer explicitly instead of reading `process.env`.
 *
 * Tests use it to point at a scratch database. Applications normally pass
 * nothing and let the first `getTenantDataSource` read the environment.
 */
export function configureDatabase(config: DatabaseConfig): void {
  if (state !== undefined) {
    throw new Error(
      'configureDatabase() called after the database was already in use. Call closeDatabase() first.',
    );
  }
  state = createState(config);
}

function createState(config: DatabaseConfig): DatabaseState {
  return {
    config,
    tenants: new WarmLruCache<TenantId, TenantDataSource>({
      max: config.DB_TENANT_CACHE_MAX,
      idleMs: config.DB_TENANT_CACHE_IDLE_MS,
      // Every entry currently shares the process-wide app pool, so there is
      // nothing per-tenant to close. P35 replaces this with a pool shutdown for
      // entries that own one.
      dispose: () => undefined,
    }),
  };
}

function getState(): DatabaseState {
  state ??= createState(loadDatabaseConfig());
  return state;
}

// ---------------------------------------------------------------------------
// The tenant seam
// ---------------------------------------------------------------------------

/**
 * Returns the data source for one tenant, warm if it has been used recently.
 *
 * The `tenantId` is re-parsed rather than trusted. It arrives from a JWT claim,
 * and a value that is not a UUID has no business reaching a `set_config` call.
 */
export async function getTenantDataSource(tenantId: TenantId | string): Promise<TenantDataSource> {
  const id = toTenantId(tenantId);
  const current = getState();
  return current.tenants.getOrCreate(id, async () => createSharedTenantDataSource(id));
}

/** Convenience wrapper: acquire the data source and run one transaction on it. */
export async function withTenant<T>(
  tenantId: TenantId | string,
  fn: (tx: TenantTransaction) => Promise<T>,
): Promise<T> {
  const dataSource = await getTenantDataSource(tenantId);
  return dataSource.transaction(fn);
}

async function createSharedTenantDataSource(tenantId: TenantId): Promise<TenantDataSource> {
  const current = getState();
  const db = await getAppDb();
  const statementTimeoutMs = String(current.config.DB_STATEMENT_TIMEOUT_MS);

  return {
    tenantId,
    transaction: async <T>(fn: (tx: TenantTransaction) => Promise<T>): Promise<T> =>
      db.transaction().execute(async (trx) => {
        // One round trip, before anything else runs on this connection:
        // arm RLS for this tenant and cap how long the transaction may hold a
        // pooled connection. Both are transaction-local.
        await sql`select
            set_config('app.tenant_id', ${tenantId}, true),
            set_config('statement_timeout', ${statementTimeoutMs}, true)`.execute(trx);

        return fn(buildTenantTransaction({ tenantId, trx }));
      }),
  };
}

/**
 * Assembles the repositories for one tenant transaction.
 *
 * Exported inside the package because the isolation harness builds a
 * transaction over the owner connection, where RLS does not apply, to prove the
 * repository layer stands up on its own. Both paths going through one factory
 * means a repository added here cannot be left out of the suite that tests it.
 */
export function buildTenantTransaction(scope: TenantScope): InternalTenantTransaction {
  return {
    tenantId: scope.tenantId,
    trx: scope.trx,
    tenantUsers: new TenantUsersRepository(scope),
    auditLog: new AuditLogRepository(scope),
    sessions: new SessionsRepository(scope),
    invitations: new InvitationsRepository(scope),
    impersonation: new ImpersonationRepository(scope),
    offlineGrants: new OfflineGrantsRepository(scope),
    idempotency: new IdempotencyRepository(scope),
    jobs: new JobsRepository(scope),
    forms: new FormsRepository(scope),
    submissions: new SubmissionsRepository(scope),
    files: new FilesRepository(scope),
    customers: new CustomersRepository(scope),
    crmLeads: new CrmLeadsRepository(scope),
    crmPipelines: new CrmPipelinesRepository(scope),
    crmOpportunities: new CrmOpportunitiesRepository(scope),
    crmActivities: new CrmActivitiesRepository(scope),
    crmReports: new CrmReportsRepository(scope),
    inventoryCatalogue: new InventoryCatalogueRepository(scope),
    inventoryStock: new InventoryStockRepository(scope),
    inventoryPurchasing: new InventoryPurchasingRepository(scope),
    inventoryMaterials: new InventoryMaterialsRepository(scope),
    salesQuotes: new SalesQuotesRepository(scope),
    salesOrders: new SalesOrdersRepository(scope),
    financeInvoices: new FinanceInvoicesRepository(scope),
    financePayments: new FinancePaymentsRepository(scope),
    assets: new AssetsRepository(scope),
    documentTemplates: new DocumentTemplatesRepository(scope),
    documents: new DocumentsRepository(scope),
    eta: new EtaRepository(scope),
    ledger: new LedgerRepository(scope),
    ledgerReports: new LedgerReportsRepository(scope),
    memberGrants: new MemberGrantsRepository(scope),
    hrEmployees: new HrEmployeesRepository(scope),
    hrExpenses: new HrExpensesRepository(scope),
    expenseMonths: new ExpenseMonthsRepository(scope),
    formActions: new FormActionsRepository(scope),
    hrPayroll: new HrPayrollRepository(scope),
    manufacturing: new ManufacturingRepository(scope),
    customerTimeline: new CustomerTimelineRepository(scope),
    analytics: new AnalyticsRepository(scope),
    tenantRoles: new TenantRolesRepository(scope),
    inventoryLots: new InventoryLotsRepository(scope),
    supplierPrices: new SupplierPricesRepository(scope),
    inventoryReplenishment: new InventoryReplenishmentRepository(scope),
    salesDeliveries: new SalesDeliveriesRepository(scope),
    workOrderPurchases: new WorkOrderPurchasesRepository(scope),
    sites: new SitesRepository(scope),
    jobTypes: new JobTypesRepository(scope),
    workOrders: new WorkOrdersRepository(scope),
    visits: new WorkOrderVisitsRepository(scope),
    qualifications: new QualificationsRepository(scope),
    contracts: new ContractsRepository(scope),
    maintenance: new MaintenanceRepository(scope),
    deadlines: new DeadlinesRepository(scope),
    attachments: new AttachmentsRepository(scope),
    savedViews: new SavedViewsRepository(scope),
    imports: new ImportsRepository(scope),
    sync: new SyncRepository(scope),
    shifts: new ShiftsRepository(scope),
    pushDevices: new PushDevicesRepository(scope),
    formTemplates: new FormTemplatesReader(scope.trx),
    featureFlags: new FeatureFlagsReader(scope.trx, scope.tenantId),
    dataExport: new TenantDataExportRepository(scope),
    storageHistory: new TenantStorageHistory(scope.trx, scope.tenantId),
    subscription: new TenantSubscriptionReader(scope.trx, scope.tenantId),
    settings: new TenantSettingsRepository(scope.trx, scope.tenantId),
    demo: new DemoDataRepository(scope.trx, scope.tenantId),
    aiUsage: new AiUsageRepository(scope),
    aiConversations: new AiConversationsRepository(scope),
    aiActions: new AiActionsRepository(scope),
    aiMemberLimits: new AiMemberLimitsRepository(scope),
  };
}

// ---------------------------------------------------------------------------
// Pools
// ---------------------------------------------------------------------------

async function getAppDb(): Promise<Kysely<Database>> {
  const current = getState();
  current.appDb ??= (async () => {
    const pool = new Pool({
      connectionString: current.config.DATABASE_URL,
      max: current.config.DB_POOL_MAX,
      idleTimeoutMillis: current.config.DB_POOL_IDLE_MS,
      connectionTimeoutMillis: current.config.DB_POOL_ACQUIRE_TIMEOUT_MS,
      // Supavisor terminates idle connections itself; keepalive stops a NAT in
      // between silently dropping one we still think is good.
      keepAlive: true,
      application_name: 'integr8-api',
    });
    current.appPool = pool;

    const db = new Kysely<Database>({
      dialect: new PostgresDialect({ pool }),
      // Every statement the runtime issues passes the guard. Attaching it to
      // the instance rather than to each transaction means a future code path
      // that gets a connection some other way is still covered.
      plugins: [new TenantGuardPlugin()],
    });
    await assertRlsEnforced(db);
    return db;
  })();

  try {
    return await current.appDb;
  } catch (error) {
    // A failed assertion must not wedge the process into never retrying.
    current.appDb = undefined;
    await current.appPool?.end().catch(() => undefined);
    current.appPool = undefined;
    throw error;
  }
}

/**
 * The platform connection, for the operations that are legitimately outside
 * every tenant: creating a company, reading `platform_users`, the job queue,
 * metering, the scheduled purge.
 *
 * In a deployment it connects as `integr8_platform` (`DATABASE_URL_PLATFORM`),
 * which bypasses RLS but is not a superuser and owns nothing; on a laptop and
 * in the suites it may fall back to the owner. Either way RLS does not apply.
 * Nothing that serves a tenant request may use this, and P03 puts platform
 * authentication and a mandatory audit entry in front of every caller that
 * does.
 */
export function getPlatformDataSource(): PlatformDataSource {
  const db = getPlatformDb();
  return {
    tenants: new TenantsRepository(db),
    platformUsers: new PlatformUsersRepository(db),
    formTemplates: new FormTemplatesWriter(db),
    storage: new StorageRegistry(db),
    platformSessions: new PlatformSessionsRepository(db),
    platformAudit: new PlatformAuditRepository(db),
    settings: new PlatformSettingsRepository(db),
    lifecycle: new TenantLifecycleRepository(db),
    identityDeletions: new IdentityDeletionsRepository(db),
    insights: new PlatformInsightsRepository(db),
    health: new PlatformHealthRepository(db),
    metering: new StorageMeteringRepository(db),
    billing: new BillingRepository(db),
    tenantSettings: new TenantSettingsWriter(db),
    publicQuotes: new PublicQuotesLookup(db),
    publicDocuments: new PublicDocumentsLookup(db),
    publicAssetTags: new PublicAssetTagsLookup(db),
    websiteKeys: new WebsiteKeysRepository(db),
    housekeeping: new HousekeepingRepository(db),
    ai: new AiPlatformRepository(db),
    testOutbox: new TestOutboxRepository(db),
    jobs: {
      claim: (options) => claimJobs(db, options),
      complete: (jobId, options) => completeJob(db, jobId, options),
      fail: (jobId, options) => failJob(db, jobId, options),
    },
  };
}

/**
 * The platform connection's Kysely handle. Internal: seeding, the readiness
 * check and the test harness need to write or read rows no repository offers,
 * and none of them is a tenant request.
 */
export function getPlatformDb(): Kysely<Database> {
  const current = getState();
  current.adminDb ??= (() => {
    const pool = new Pool({
      connectionString: requirePlatformConnectionString(current.config),
      // Deliberately small. Platform connections bypass RLS, so the fewer of
      // them exist at once the better.
      max: 2,
      idleTimeoutMillis: current.config.DB_POOL_IDLE_MS,
      connectionTimeoutMillis: current.config.DB_POOL_ACQUIRE_TIMEOUT_MS,
      application_name: 'integr8-platform',
    });
    current.adminPool = pool;
    return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  })();

  return current.adminDb;
}

/**
 * The schema owner's Kysely handle, always `DATABASE_URL_ADMIN`.
 *
 * For the few things the platform role is deliberately unable to do: the
 * development seed reset lifts an append-only trigger, which takes ownership.
 * Never used by the API or the worker, which do not have the owner's password.
 */
export function getOwnerDb(): Kysely<Database> {
  const current = getState();
  current.ownerDb ??= (() => {
    const pool = new Pool({
      connectionString: requireAdminConnectionString(current.config),
      max: 1,
      idleTimeoutMillis: current.config.DB_POOL_IDLE_MS,
      connectionTimeoutMillis: current.config.DB_POOL_ACQUIRE_TIMEOUT_MS,
      application_name: 'integr8-owner',
    });
    current.ownerPool = pool;
    return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  })();

  return current.ownerDb;
}

/**
 * The connection sign-in uses before it knows which company it is dealing with.
 */
export async function getAuthDataSource(): Promise<AuthDataSource> {
  const db = await getAuthDb();
  return {
    loginSecurity: new LoginSecurityRepository(db),
    memberships: new AuthMembershipsRepository(db),
    rateLimits: new RateLimitRepository(db),
  };
}

async function getAuthDb(): Promise<Kysely<Database>> {
  const current = getState();
  current.authDb ??= (async () => {
    const pool = new Pool({
      connectionString: requireAuthConnectionString(current.config),
      // Sign-in is a small fraction of traffic and every connection here can
      // read across companies, so the pool is deliberately tight.
      max: current.config.DB_AUTH_POOL_MAX,
      idleTimeoutMillis: current.config.DB_POOL_IDLE_MS,
      connectionTimeoutMillis: current.config.DB_POOL_ACQUIRE_TIMEOUT_MS,
      keepAlive: true,
      application_name: 'integr8-auth',
    });
    current.authPool = pool;

    const db = new Kysely<Database>({
      dialect: new PostgresDialect({ pool }),
      plugins: [new TenantGuardPlugin()],
    });
    await assertAuthRoleIsNarrow(db);
    return db;
  })();

  try {
    return await current.authDb;
  } catch (error) {
    current.authDb = undefined;
    await current.authPool?.end().catch(() => undefined);
    current.authPool = undefined;
    throw error;
  }
}

/** Closes every pool and clears module state. Call on shutdown and between test files. */
export async function closeDatabase(): Promise<void> {
  const current = state;
  state = undefined;
  if (current === undefined) {
    return;
  }
  await current.tenants.drain();
  await current.appDb?.then((db) => db.destroy()).catch(() => undefined);
  await current.authDb?.then((db) => db.destroy()).catch(() => undefined);
  await current.adminDb?.destroy().catch(() => undefined);
  await current.ownerDb?.destroy().catch(() => undefined);
}

// ---------------------------------------------------------------------------
// The startup assertion
// ---------------------------------------------------------------------------

export class RlsNotEnforcedError extends Error {
  constructor(reasons: string[]) {
    super(
      [
        'Refusing to serve tenant traffic: row-level security is not enforced for this connection.',
        ...reasons.map((reason) => `  - ${reason}`),
        '',
        'DATABASE_URL must connect as integr8_app, which is neither the schema owner nor a',
        'superuser. See docs/database/README.md.',
      ].join('\n'),
    );
    this.name = 'RlsNotEnforcedError';
  }
}

/**
 * Proves, at pool creation, that this connection is actually subject to RLS.
 *
 * Tables are `enable row level security` but not `force`, so the owner bypasses
 * every policy — which is what makes the repository-isolation suite meaningful,
 * and what makes connecting as the owner catastrophic. A connection string
 * edited in a hurry is exactly how that happens, so it is checked rather than
 * assumed, once, at startup.
 *
 * The checks are deliberately overlapping: three catalogue facts and one
 * empirical probe. The probe is the one that cannot be fooled by a privilege we
 * did not think to look for.
 */
export async function assertRlsEnforced(db: Kysely<Database>): Promise<void> {
  const reasons: string[] = [];

  const identity = await sql<{
    current_user: string;
    is_superuser: boolean;
    bypasses_rls: boolean;
  }>`
    select
      current_user::text as current_user,
      coalesce(r.rolsuper, false) as is_superuser,
      coalesce(r.rolbypassrls, false) as bypasses_rls
    from pg_roles r
    where r.rolname = current_user
  `.execute(db);

  const role = identity.rows[0];
  if (role === undefined) {
    throw new RlsNotEnforcedError(['could not read the current role from pg_roles']);
  }
  if (role.is_superuser) {
    reasons.push(`role ${role.current_user} is a superuser`);
  }
  if (role.bypasses_rls) {
    reasons.push(`role ${role.current_user} has BYPASSRLS`);
  }

  const owned = await sql<{ table_name: string }>`
    select c.relname::text as table_name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'r'
      and pg_get_userbyid(c.relowner) = current_user
    order by c.relname
  `.execute(db);

  if (owned.rows.length > 0) {
    reasons.push(
      `role ${role.current_user} owns ${String(owned.rows.length)} table(s) and so bypasses their policies: ${owned.rows
        .map((row) => row.table_name)
        .join(', ')}`,
    );
  }

  const unprotected = await sql<{ table_name: string }>`
    select c.relname::text as table_name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'r'
      and c.relname = any(${sql.val(TENANT_SCOPED_TABLES)}::text[])
      and c.relrowsecurity = false
    order by c.relname
  `.execute(db);

  if (unprotected.rows.length > 0) {
    reasons.push(
      `row-level security is disabled on: ${unprotected.rows.map((row) => row.table_name).join(', ')}`,
    );
  }

  // Empirical: `platform_users` carries no grant for `integr8_app`, so reading
  // it must fail. Succeeding means this connection has privileges the schema
  // never gave it.
  try {
    await sql`select 1 from platform_users limit 1`.execute(db);
    reasons.push(
      `role ${role.current_user} can read platform_users, which is granted to no runtime role`,
    );
  } catch {
    // Expected: insufficient_privilege.
  }

  if (reasons.length > 0) {
    throw new RlsNotEnforcedError(reasons);
  }
}

export class AuthRoleTooBroadError extends Error {
  constructor(reasons: string[]) {
    super(
      [
        'Refusing to open the pre-authentication pool: this role can reach more than sign-in needs.',
        ...reasons.map((reason) => `  - ${reason}`),
        '',
        'DATABASE_URL_AUTH must connect as integr8_auth, which holds privileges on',
        'login_attempts, account_locks and the auth_memberships view and nothing else.',
        'See docs/database/README.md.',
      ].join('\n'),
    );
    this.name = 'AuthRoleTooBroadError';
  }
}

/**
 * Proves the pre-authentication connection is as narrow as it is supposed to be.
 *
 * This role exists to read across companies — that is its whole purpose, and it
 * is the one role in the system RLS cannot constrain. What keeps that safe is
 * that it can reach three objects. A connection string pointed at the wrong
 * role would turn the narrowest thing in the schema into the widest, silently,
 * so it is checked once at startup rather than assumed.
 */
export async function assertAuthRoleIsNarrow(db: Kysely<Database>): Promise<void> {
  const reasons: string[] = [];

  const identity = await sql<{
    current_user: string;
    is_superuser: boolean;
    bypasses_rls: boolean;
  }>`
    select
      current_user::text as current_user,
      coalesce(r.rolsuper, false) as is_superuser,
      coalesce(r.rolbypassrls, false) as bypasses_rls
    from pg_roles r
    where r.rolname = current_user
  `.execute(db);

  const role = identity.rows[0];
  if (role === undefined) {
    throw new AuthRoleTooBroadError(['could not read the current role from pg_roles']);
  }
  if (role.is_superuser) {
    reasons.push(`role ${role.current_user} is a superuser`);
  }
  if (role.bypasses_rls) {
    reasons.push(`role ${role.current_user} has BYPASSRLS`);
  }

  // The decisive check: every tenant-scoped table must be out of reach. If this
  // role could read one, it would read it across every company at once.
  const reachable = await sql<{ table_name: string }>`
    select distinct g.table_name::text as table_name
    from information_schema.role_table_grants g
    where g.grantee = current_user
      and g.table_schema = 'public'
      and g.table_name = any(${sql.val(TENANT_SCOPED_TABLES)}::text[])
    order by 1
  `.execute(db);

  if (reachable.rows.length > 0) {
    reasons.push(
      `role ${role.current_user} holds privileges on tenant-scoped table(s): ${reachable.rows
        .map((row) => row.table_name)
        .join(', ')}`,
    );
  }

  if (reasons.length > 0) {
    throw new AuthRoleTooBroadError(reasons);
  }
}

export class PlatformRoleTooBroadError extends Error {
  constructor(reasons: string[]) {
    super(
      [
        'Refusing to start: the platform connection has more power than it needs.',
        ...reasons.map((reason) => `  - ${reason}`),
        '',
        'DATABASE_URL_PLATFORM must connect as integr8_platform, which is neither a',
        'superuser nor the owner of any table. See docs/database/README.md.',
      ].join('\n'),
    );
    this.name = 'PlatformRoleTooBroadError';
  }
}

/**
 * Proves the platform connection is the limited role, not the owner.
 *
 * The API and the worker call this at start-up in production. The platform
 * pool reads every company's rows by design, so what limits the damage of a
 * compromised API process is that it cannot also rewrite the schema, lift a
 * guard trigger, read files through the server or reach another database —
 * all of which a superuser can. An env file that still names the owner would
 * quietly give all of that back, so it is checked rather than assumed.
 */
export async function assertPlatformRoleIsLimited(): Promise<void> {
  const db = getPlatformDb();
  const reasons: string[] = [];

  const identity = await sql<{ current_user: string; is_superuser: boolean }>`
    select current_user::text as current_user, coalesce(r.rolsuper, false) as is_superuser
    from pg_roles r
    where r.rolname = current_user
  `.execute(db);

  const role = identity.rows[0];
  if (role === undefined) {
    throw new PlatformRoleTooBroadError(['could not read the current role from pg_roles']);
  }
  if (role.is_superuser) {
    reasons.push(`role ${role.current_user} is a superuser`);
  }

  const owned = await sql<{ table_name: string }>`
    select c.relname::text as table_name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind = 'r'
      and pg_get_userbyid(c.relowner) = current_user
    order by c.relname
    limit 5
  `.execute(db);

  if (owned.rows.length > 0) {
    reasons.push(
      `role ${role.current_user} owns tables in public (${owned.rows.map((row) => row.table_name).join(', ')}, ...)`,
    );
  }

  if (reasons.length > 0) {
    throw new PlatformRoleTooBroadError(reasons);
  }
}
