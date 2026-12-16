import type { Catalogue } from './ar.js';
import type { onboardingWindowEn } from './onboarding-window.en.js';

/**
 * The onboarding window (P47), in Arabic. Mirrors `onboarding-window.en.ts`
 * key for key; the parity test fails when the two drift. Read by Integr8
 * staff while an AI tool walks them through setting a company up.
 */
export const onboardingWindowAr: Catalogue<typeof onboardingWindowEn> = {
  title: 'إعداد الشركة',
  connecting: 'جارٍ الاتصال…',
  live: 'متصل',
  disconnected: 'انقطع الاتصال، فقد أُغلقت أداة الذكاء الاصطناعي',
  failedToLoad: 'تعذّر على النافذة الوصول إلى البرنامج: {{message}}',
  inSetup: 'قيد الإعداد، لم تُنشر بعد',
  language: 'اللغة',
  stagesLabel: 'المراحل',
  stages: {
    company: 'الشركة',
    modules: 'الوحدات وعلامات التبويب',
    look: 'المظهر',
    settings: 'الإعدادات',
    roles: 'الأدوار',
    forms: 'أنواع الأعمال والنماذج',
    expenses: 'المصروفات',
    people: 'الأشخاص',
    check: 'المراجعة',
    handover: 'التسليم',
  },
  status: {
    todo: 'لم تبدأ',
    doing: 'الآن',
    done: 'تمّت',
    skipped: 'تم تخطيها',
  },
  question: {
    heading: 'السؤال',
    none: 'لا يوجد سؤال الآن. أداة الذكاء الاصطناعي تعمل، أو تنتظرك في الطرفية.',
    answerLabel: 'إجابتك',
    send: 'إرسال',
    sent: 'أُرسلت. ستقرؤها أداة الذكاء الاصطناعي بعد قليل.',
    orTerminal: 'يمكنك أيضًا الإجابة في الطرفية.',
    ownColour: 'أو اختر لونًا خاصًا بك',
  },
  preview: {
    heading: 'المعاينة',
    tabs: {
      app: 'تطبيق سطح المكتب',
      forms: 'النماذج',
      people: 'الأشخاص والأدوار',
      checklist: 'قائمة المراجعة',
    },
    note: 'هكذا سيبدو تطبيق سطح المكتب الخاص بالشركة. تعرض القائمة كل علامات التبويب التي يراها المالك.',
    noLogo: 'لا يوجد شعار بعد',
    dashboard: 'لوحة التحكم',
    dashboardBody: 'يبدأ موظفو الشركة من هنا.',
    formsNone: 'لا توجد نماذج بعد.',
    formMonthly: 'شهري',
    trying: 'يُعرض الآن {{colour}}. لم يُرسل بعد: اضغط إرسال لاختياره.',
    openFormsPreview: 'فتح معاينة النموذج',
    rolesHeading: 'الأدوار',
    rolesNone: 'لم تُختر أدوار بعد.',
    peopleHeading: 'الأشخاص، تُرسل دعواتهم عند النشر',
    peopleNone: 'لم يُضف أحد بعد.',
    checklistNone: 'تظهر قائمة المراجعة في مرحلة المراجعة.',
    done: 'تمّ',
    missing: 'ناقص',
    settingsHeading: 'الإعدادات',
  },
};
