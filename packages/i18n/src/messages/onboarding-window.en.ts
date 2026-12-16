/**
 * The onboarding window (P47): the page the developer MCP server serves on
 * an Integr8 staff member's own computer while an AI tool walks them through
 * setting a company up. Arabic is in `onboarding-window.ar.ts`; the parity
 * test in this folder checks the two agree.
 */
export const onboardingWindowEn = {
  title: 'Onboarding',
  connecting: 'Connecting…',
  live: 'Live',
  disconnected: 'Disconnected, the AI tool was closed',
  failedToLoad: 'The window could not reach the program: {{message}}',
  inSetup: 'In setup, not published',
  language: 'Language',
  stagesLabel: 'Stages',
  stages: {
    company: 'Company',
    modules: 'Modules and tabs',
    look: 'Look',
    settings: 'Settings',
    roles: 'Roles',
    forms: 'Job types and forms',
    expenses: 'Expenses',
    people: 'People',
    check: 'Check',
    handover: 'Hand-over',
  },
  status: {
    todo: 'Not started',
    doing: 'Now',
    done: 'Done',
    skipped: 'Skipped',
  },
  question: {
    heading: 'Question',
    none: 'No question right now. The AI tool is working, or waiting for you in the terminal.',
    answerLabel: 'Your answer',
    send: 'Send',
    sent: 'Sent. The AI tool will read it next.',
    orTerminal: 'You can also answer in the terminal.',
    ownColour: 'Or pick a colour of your own',
  },
  preview: {
    heading: 'Preview',
    tabs: {
      app: 'Desktop app',
      forms: 'Forms',
      people: 'People and roles',
      checklist: 'Checklist',
    },
    note: 'How the company’s desktop app will look. The menu shows every tab an owner sees.',
    noLogo: 'No logo yet',
    dashboard: 'Dashboard',
    dashboardBody: 'The company’s people start here.',
    formsNone: 'No forms yet.',
    formMonthly: 'Monthly',
    trying: 'Showing {{colour}}. Not sent yet: press Send to choose it.',
    openFormsPreview: 'Open the form preview',
    rolesHeading: 'Roles',
    rolesNone: 'No roles chosen yet.',
    peopleHeading: 'People, invited when published',
    peopleNone: 'Nobody added yet.',
    checklistNone: 'The checklist appears at the check stage.',
    done: 'Done',
    missing: 'Missing',
    settingsHeading: 'Settings',
  },
} as const;
