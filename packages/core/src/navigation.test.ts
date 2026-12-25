import { describe, expect, it } from 'vitest';
import {
  isSectionHidden,
  NAV_GROUPS,
  NAV_SECTIONS,
  PHONE_SCREEN_SECTIONS,
  shownTabs,
  SWITCHABLE_NAV_SECTIONS,
  tabChoice,
  visibleNavigation,
} from './navigation.js';
import { permissionsFor, permissionsHeld } from './permissions.js';

describe('the dashboard map', () => {
  it('gives every section a unique key', () => {
    const keys = NAV_SECTIONS.map((section) => section.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('shows an owner the company screens in one menu (P42)', () => {
    const keys = visibleNavigation(permissionsHeld({ role: 'owner' }))
      .flatMap((g) => g.sections)
      .map((s) => s.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        'schedule',
        'getStarted',
        'people',
        'companyRoles',
        'companySettings',
        'websiteAccess',
        'storage',
        'billing',
      ]),
    );
  });

  it('shows the assistant only when the caller says it is on for this seat and app', () => {
    const without = visibleNavigation(permissionsFor('viewer')).flatMap((g) => g.sections);
    expect(without.map((s) => s.key)).not.toContain('assistant');
    const withIt = visibleNavigation(permissionsFor('viewer'), undefined, {
      assistant: true,
    }).flatMap((g) => g.sections);
    expect(withIt.map((s) => s.key)).toContain('assistant');
    expect(withIt[0]?.key).toBe('dashboard');
    expect(withIt[1]?.key).toBe('assistant');
  });

  it('shows the set-up group only to staff acting as the company', () => {
    for (const role of ['owner', 'admin', 'engineer'] as const) {
      const groups = visibleNavigation(permissionsHeld({ role }));
      expect(
        groups.map((g) => g.group),
        role,
      ).not.toContain('setup');
    }
    const staff = visibleNavigation(
      permissionsHeld({ role: 'owner', impersonatedBy: { pid: 'p', gid: 'g' } }),
    );
    expect(staff.find((g) => g.group === 'setup')?.sections.map((s) => s.key)).toEqual([
      'forms',
      'jobTypes',
      'branding',
      'eInvoicingSwitch',
    ]);
  });

  it('shows branding only to staff sitting in the seat', () => {
    const owner = visibleNavigation(permissionsHeld({ role: 'owner' }));
    expect(owner.flatMap((g) => g.sections).map((s) => s.key)).not.toContain('branding');
    const staff = visibleNavigation(
      permissionsHeld({ role: 'owner', impersonatedBy: { pid: 'p', gid: 'g' } }),
    );
    expect(staff.flatMap((g) => g.sections).map((s) => s.key)).toContain('branding');
  });

  it('shows a viewer no imports, no timesheets and no empty operations heading', () => {
    const groups = visibleNavigation(permissionsFor('viewer'));
    const keys = groups.flatMap((g) => g.sections).map((s) => s.key);
    expect(keys).not.toContain('imports');
    expect(keys).not.toContain('timesheets');
    expect(keys).toContain('customers');
    for (const group of groups) {
      expect(group.sections.length).toBeGreaterThan(0);
    }
  });

  it('shows the CRM only to a company that has it, and only to seats that may read it', () => {
    const keysFor = (
      role: 'owner' | 'dispatcher' | 'engineer' | 'viewer',
      features?: Record<string, boolean>,
    ) =>
      visibleNavigation(permissionsFor(role), features)
        .flatMap((g) => g.sections)
        .map((s) => s.key);

    // A caller that passes no flags shows no module-gated section at all.
    expect(keysFor('owner')).not.toContain('crm');
    expect(keysFor('owner', { crm: false })).not.toContain('crm');
    expect(keysFor('owner', { crm: true })).toContain('crm');
    expect(keysFor('dispatcher', { crm: true })).toEqual(
      expect.arrayContaining(['crm', 'leads', 'opportunities', 'activities']),
    );
    expect(keysFor('owner', { crm: false })).not.toContain('opportunities');
    // Inventory: engineers see it (their van), viewers too; nobody without the module.
    expect(keysFor('engineer', { inventory: true })).toEqual(
      expect.arrayContaining(['inventory', 'items', 'stockLocations']),
    );
    expect(keysFor('owner', { crm: true })).not.toContain('inventory');
    expect(keysFor('viewer', { crm: true })).toContain('crm');
    expect(keysFor('engineer', { crm: true })).not.toContain('crm');
  });

  it('shows manufacturing under inventory, only with inventory on as well', () => {
    const inventory = (
      seat: Parameters<typeof permissionsHeld>[0],
      features?: Record<string, boolean>,
    ) =>
      visibleNavigation(permissionsHeld(seat), features)
        .find((group) => group.group === 'inventory')
        ?.sections.map((section) => section.key);
    const making = ['boms', 'assemblyOrders', 'materialPlans'];
    const both = { inventory: true, manufacturing: true };

    expect(inventory({ role: 'owner' }, both)).toEqual(expect.arrayContaining(making));
    expect(inventory({ role: 'viewer' }, both)).toEqual(expect.arrayContaining(making));
    expect(inventory({ role: 'dispatcher', grants: ['inventory_manager'] }, both)).toEqual(
      expect.arrayContaining(making),
    );
    expect(inventory({ role: 'engineer' }, both)).not.toContain('boms');
    // The module needs inventory: without it, nothing of manufacturing shows.
    expect(
      visibleNavigation(permissionsHeld({ role: 'owner' }), { manufacturing: true })
        .flatMap((group) => group.sections)
        .map((section) => section.key),
    ).not.toContain('boms');
    expect(inventory({ role: 'owner' }, { inventory: true })).not.toContain('assemblyOrders');
  });

  it('shows the ledger under accounting to owners, admins and viewers of a company that has it', () => {
    const groupsFor = (role: 'owner' | 'admin' | 'dispatcher' | 'engineer' | 'viewer') =>
      visibleNavigation(permissionsFor(role), { ledger: true });
    const accounting = (role: 'owner' | 'admin' | 'dispatcher' | 'engineer' | 'viewer') =>
      groupsFor(role)
        .find((group) => group.group === 'accounting')
        ?.sections.map((section) => section.key);

    expect(accounting('owner')).toEqual(['ledger', 'journals', 'ledgerReports']);
    expect(accounting('admin')).toEqual(['ledger', 'journals', 'ledgerReports']);
    expect(accounting('viewer')).toEqual(['ledger', 'journals', 'ledgerReports']);
    expect(accounting('dispatcher')).toBeUndefined();
    expect(accounting('engineer')).toBeUndefined();
    // Without the module, no accounting heading at all.
    expect(
      visibleNavigation(permissionsFor('owner'), { ledger: false }).map((g) => g.group),
    ).not.toContain('accounting');
    // Right after finance, in the menu's order.
    expect(NAV_GROUPS.indexOf('accounting')).toBe(NAV_GROUPS.indexOf('finance') + 1);
  });

  it('shows HR after accounting: the lists to those who may use them, a profile and claims to everybody', () => {
    const hr = (seat: Parameters<typeof permissionsHeld>[0], features?: Record<string, boolean>) =>
      visibleNavigation(permissionsHeld(seat), features)
        .find((group) => group.group === 'hr')
        ?.sections.map((section) => section.key);
    const everything = ['employees', 'expenseClaims', 'myProfile', 'myExpenses'];

    expect(hr({ role: 'owner' }, { hr: true })).toEqual(everything);
    expect(hr({ role: 'admin' }, { hr: true })).toEqual(everything);
    expect(hr({ role: 'hr_manager' }, { hr: true })).toEqual(everything);
    // Every member claims expenses back; only approvers see everybody's claims.
    expect(hr({ role: 'engineer' }, { hr: true })).toEqual(['myProfile', 'myExpenses']);
    expect(hr({ role: 'viewer' }, { hr: true })).toEqual(['myProfile', 'myExpenses']);
    // A grant on top of a role brings the lists with it.
    expect(hr({ role: 'dispatcher', grants: ['hr_manager'] }, { hr: true })).toEqual(everything);
    // Without the module, no HR heading at all, for anybody.
    expect(hr({ role: 'owner' })).toBeUndefined();
    expect(hr({ role: 'owner' }, { hr: false })).toBeUndefined();
    expect(NAV_GROUPS.indexOf('hr')).toBe(NAV_GROUPS.indexOf('accounting') + 1);
    // Payroll's sections need its module on top of HR's.
    expect(hr({ role: 'owner' }, { hr: true, payroll: false })).toEqual(everything);
    expect(hr({ role: 'owner' }, { hr: false, payroll: true })).toBeUndefined();
    // A viewer still sees their own profile and claims.
    expect(
      visibleNavigation(permissionsHeld({ role: 'viewer' }), { hr: true })
        .flatMap((group) => group.sections)
        .map((section) => section.key),
    ).toEqual(expect.arrayContaining(['myProfile', 'myExpenses']));
  });

  it('shows payroll inside HR: runs and rules to those who keep payroll, payslips to everybody', () => {
    const hr = (seat: Parameters<typeof permissionsHeld>[0], features?: Record<string, boolean>) =>
      visibleNavigation(permissionsHeld(seat), features)
        .find((group) => group.group === 'hr')
        ?.sections.map((section) => section.key);
    const on = { hr: true, payroll: true };

    expect(hr({ role: 'owner' }, on)).toEqual([
      'employees',
      'expenseClaims',
      'payRuns',
      'payrollRules',
      'myProfile',
      'myExpenses',
      'myPayslips',
    ]);
    expect(hr({ role: 'hr_manager' }, on)).toEqual(hr({ role: 'owner' }, on));
    // An admin approves claims but does not keep payroll.
    expect(hr({ role: 'admin' }, on)).toEqual([
      'employees',
      'expenseClaims',
      'myProfile',
      'myExpenses',
      'myPayslips',
    ]);
    expect(hr({ role: 'engineer' }, on)).toEqual(['myProfile', 'myExpenses', 'myPayslips']);
    // The HR grant brings payroll with it.
    expect(hr({ role: 'dispatcher', grants: ['hr_manager'] }, on)).toEqual(
      expect.arrayContaining(['payRuns', 'payrollRules', 'myPayslips']),
    );
    // Payroll without HR counts as off; HR without payroll shows no payroll.
    expect(hr({ role: 'owner' }, { hr: false, payroll: true })).toBeUndefined();
    expect(hr({ role: 'owner' }, { hr: true })).not.toContain('myPayslips');
  });

  it('lists the eighth round’s screens, each to the seats its screen serves', () => {
    const group = (
      seat: Parameters<typeof permissionsHeld>[0],
      name: 'crm' | 'inventory',
      features: Record<string, boolean>,
    ) =>
      visibleNavigation(permissionsHeld(seat), features)
        .find((entry) => entry.group === name)
        ?.sections.map((section) => section.key);
    const everything = { crm: true, inventory: true, purchasing: true };

    // Pipelines to those who keep them; reports to everybody who reads the CRM.
    expect(group({ role: 'owner' }, 'crm', everything)).toEqual([
      'crm',
      'leads',
      'opportunities',
      'activities',
      'pipelines',
      'crmReports',
    ]);
    expect(group({ role: 'dispatcher' }, 'crm', everything)).not.toContain('pipelines');
    expect(group({ role: 'viewer' }, 'crm', everything)).toContain('crmReports');
    expect(group({ role: 'owner' }, 'crm', { inventory: true })).toBeUndefined();

    // Parts used to whoever reads stock; the van queue to those who move it;
    // the serial lookup (ninth round) to whoever reads stock; reorder, after
    // purchase orders, to those who buy.
    expect(group({ role: 'owner' }, 'inventory', everything)).toEqual([
      'inventory',
      'items',
      'stockLocations',
      'partsUsage',
      'vanRequests',
      'serialLookup',
      'suppliers',
      'purchaseOrders',
      'reorder',
    ]);
    expect(group({ role: 'dispatcher' }, 'inventory', everything)).toEqual(
      expect.arrayContaining(['partsUsage', 'vanRequests', 'reorder']),
    );
    const engineer = group({ role: 'engineer' }, 'inventory', everything);
    expect(engineer).toContain('partsUsage');
    expect(engineer).not.toContain('vanRequests');
    expect(engineer).not.toContain('reorder');
    expect(group({ role: 'viewer' }, 'inventory', everything)).not.toContain('reorder');
    // Reorder is purchasing's: without that module, no entry.
    expect(group({ role: 'owner' }, 'inventory', { inventory: true })).not.toContain('reorder');
  });
});

describe('the tabs staff switch per company (0075)', () => {
  const owner = permissionsFor('owner');
  const keysOf = (groups: ReturnType<typeof visibleNavigation>) =>
    groups.flatMap((group) => group.sections).map((section) => section.key);

  it('never offers a switch for the dashboard or the staff-only screens', () => {
    const keys = SWITCHABLE_NAV_SECTIONS.map((section) => section.key);
    expect(keys).not.toContain('dashboard');
    expect(keys).not.toContain('forms');
    expect(keys).not.toContain('branding');
    expect(keys).toContain('timesheets');
    expect(keys).toContain('quotes');
  });

  it('leaves a hidden tab out of the menu, but never the dashboard', () => {
    const shown = keysOf(
      visibleNavigation(owner, undefined, { hidden: ['timesheets', 'dashboard'] }),
    );
    expect(shown).not.toContain('timesheets');
    expect(shown).toContain('dashboard');
    expect(shown).toContain('workOrders');
  });

  it('switches a module on with any of its tabs, its base with it, and off with none', () => {
    const choice = tabChoice(['payRuns', 'quotes']);
    expect(choice.modules.payroll).toBe(true);
    expect(choice.modules.hr).toBe(true);
    expect(choice.modules.sales).toBe(true);
    expect(choice.modules.crm).toBe(false);
    expect(choice.hidden).toContain('salesOrders');
    expect(choice.hidden).toContain('employees');
    expect(choice.hidden).not.toContain('quotes');
    expect(choice.hidden).toContain('timesheets');
    // CRM ends up off, which hides its tabs; they stay off the list so that
    // switching CRM back on later brings them back.
    expect(choice.hidden).not.toContain('leads');
    expect(choice.modules).not.toHaveProperty('website_files');
  });

  it('reads back the tabs chosen', () => {
    const choice = tabChoice(['quotes', 'timesheets']);
    const features = Object.fromEntries(
      Object.entries(choice.modules).map(([module, on]) => [module, on === true]),
    );
    expect(shownTabs(choice.hidden, features).sort()).toEqual(['quotes', 'timesheets']);
  });

  it('maps every phone screen to a tab that can be switched', () => {
    for (const key of Object.values(PHONE_SCREEN_SECTIONS)) {
      expect(isSectionHidden(key, [key])).toBe(true);
    }
    expect(isSectionHidden('dashboard', ['dashboard'])).toBe(false);
  });
});
