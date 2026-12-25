import type { ApiConfig } from '../config.js';
import type { AnyRoute } from '../http/routes.js';
import { healthRoutes } from './health.js';
import { aiRoutes } from './v1/ai.js';
import { aiShareRoutes } from './v1/ai-shares.js';
import { authRoutes } from './v1/auth.js';
import { billingRoutes } from './v1/billing.js';
import { memberRoutes } from './v1/members.js';
import { onboardingRoutes } from './v1/onboarding.js';
import { settingsRoutes } from './v1/settings.js';
import { activityRoutes } from './v1/crm-activities.js';
import { opportunityRoutes } from './v1/crm-opportunities.js';
import { pipelineEditRoutes } from './v1/crm-pipelines.js';
import { customerTimelineRoute } from './v1/customer-timeline.js';
import { analyticsRoutes } from './v1/analytics.js';
import { roleRoutes } from './v1/roles.js';
import { itemMediaRoutes } from './v1/item-media.js';
import { priceListRoutes } from './v1/price-lists.js';
import { salesDeliveryRoutes } from './v1/sales-deliveries.js';
import { vanRequestRoutes } from './v1/van-requests.js';
import { workOrderPurchaseRoutes } from './v1/work-order-purchases.js';
import { crmRoutes } from './v1/crm.js';
import { stockRoutes } from './v1/inventory-stock.js';
import { stockTrackingRoutes } from './v1/stock-tracking.js';
import { catalogueRoutes } from './v1/inventory.js';
import { purchasingRoutes } from './v1/purchasing.js';
import { invoiceRoutes } from './v1/finance-invoices.js';
import { paymentRoutes } from './v1/finance-payments.js';
import { assetRoutes } from './v1/assets.js';
import { ledgerRoutes } from './v1/ledger.js';
import { ledgerPostingRoutes } from './v1/ledger-postings.js';
import { ledgerReportRoutes } from './v1/ledger-reports.js';
import { hrRoutes } from './v1/hr.js';
import { expenseRoutes } from './v1/expenses.js';
import { expenseMonthRoutes } from './v1/expense-months.js';
import { payrollRoutes } from './v1/payroll.js';
import { manufacturingRoutes } from './v1/manufacturing.js';
import { salesOrderRoutes } from './v1/sales-orders.js';
import { salesPublicRoutes } from './v1/sales-public.js';
import { quoteRoutes } from './v1/sales-quotes.js';
import { materialRoutes } from './v1/work-order-materials.js';
import { customerRoutes } from './v1/customers.js';
import { importRoutes } from './v1/imports.js';
import { jobTypeRoutes } from './v1/job-types.js';
import { workOrderRoutes } from './v1/work-orders.js';
import { scheduleRoutes } from './v1/schedule.js';
import { qualificationRoutes } from './v1/qualifications.js';
import { contractRoutes } from './v1/contracts.js';
import { deadlineRoutes } from './v1/deadlines.js';
import { maintenanceRoutes } from './v1/maintenance.js';
import { formRoutes } from './v1/forms.js';
import { mediaRoutes } from './v1/media.js';
import { platformRoutes } from './v1/platform/index.js';
import { publicBrandRoutes } from './v1/public-brand.js';
import { submissionRoutes } from './v1/submissions.js';
import { businessDocumentRoutes } from './v1/business-documents.js';
import { documentRoutes } from './v1/documents.js';
import { documentTemplateCopyRoutes } from './v1/document-template-copy.js';
import { formCopyRoutes } from './v1/form-copy.js';
import { formPackageRoutes } from './v1/form-package.js';
import { documentPublicRoutes } from './v1/documents-public.js';
import { assetTagPublicRoutes } from './v1/asset-tags-public.js';
import { websiteDataRoutes } from './v1/website-data.js';
import { etaSettingsRoutes } from './v1/e-invoicing.js';
import { etaDocumentRoutes } from './v1/e-invoicing-documents.js';
import { etaSwitchRoutes } from './v1/e-invoicing-switch.js';
import { syncRoutes } from './v1/sync.js';
import { timeRoutes } from './v1/time.js';
import { workspaceRoutes } from './v1/workspace.js';

/**
 * Every route this deployment serves.
 *
 * One list, in one place, because it is also the input to the OpenAPI document
 * — so "what does this API expose" has a single answer that cannot be
 * incomplete.
 */
export function allRoutes(config: ApiConfig): AnyRoute[] {
  return [
    ...healthRoutes(config.APP_ENV),
    ...authRoutes,
    ...aiRoutes,
    ...aiShareRoutes,
    ...billingRoutes,
    ...memberRoutes,
    ...settingsRoutes,
    ...publicBrandRoutes,
    ...onboardingRoutes,
    ...workspaceRoutes,
    ...formRoutes,
    ...formCopyRoutes,
    ...formPackageRoutes,
    ...submissionRoutes,
    ...documentRoutes,
    ...documentTemplateCopyRoutes,
    ...businessDocumentRoutes,
    ...documentPublicRoutes,
    ...assetTagPublicRoutes,
    ...websiteDataRoutes,
    ...etaSettingsRoutes,
    ...etaDocumentRoutes,
    ...etaSwitchRoutes,
    ...mediaRoutes,
    ...customerRoutes,
    ...crmRoutes,
    ...opportunityRoutes,
    ...pipelineEditRoutes,
    customerTimelineRoute,
    ...analyticsRoutes,
    ...roleRoutes,
    ...itemMediaRoutes,
    ...priceListRoutes,
    ...salesDeliveryRoutes,
    ...vanRequestRoutes,
    ...workOrderPurchaseRoutes,
    ...activityRoutes,
    ...catalogueRoutes,
    ...stockRoutes,
    ...stockTrackingRoutes,
    ...purchasingRoutes,
    ...materialRoutes,
    ...quoteRoutes,
    ...salesOrderRoutes,
    ...salesPublicRoutes,
    ...invoiceRoutes,
    ...paymentRoutes,
    ...assetRoutes,
    ...ledgerRoutes,
    ...ledgerPostingRoutes,
    ...ledgerReportRoutes,
    ...hrRoutes,
    ...expenseMonthRoutes,
    ...expenseRoutes,
    ...payrollRoutes,
    ...manufacturingRoutes,
    ...jobTypeRoutes,
    ...workOrderRoutes,
    ...scheduleRoutes,
    ...qualificationRoutes,
    ...contractRoutes,
    ...maintenanceRoutes,
    ...deadlineRoutes,
    ...importRoutes,
    ...syncRoutes,
    ...timeRoutes,
    ...platformRoutes,
  ];
}

/**
 * The routes that appear in the published contract.
 *
 * Health endpoints are excluded: they are for an orchestrator, they are not
 * versioned, and a client generated from this document has no business calling
 * them.
 */
export function documentedRoutes(config: ApiConfig): AnyRoute[] {
  return allRoutes(config).filter((route) => route.path.startsWith('/v1'));
}
