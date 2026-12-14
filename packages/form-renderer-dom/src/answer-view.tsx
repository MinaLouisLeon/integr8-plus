import {
  type Answers,
  type CompiledForm,
  evaluateForm,
  type Field,
  geoPointSchema,
  isAnswered,
  isCalculated,
  isQuestion,
  type MediaReference,
  mediaReferenceSchema,
  recordReferenceSchema,
  ownAnswer,
  type Section,
  storedEntries,
} from '@integr8/form-engine';
import { formatDate, formatDateTime, formatList, useTranslation } from '@integr8/i18n';
import { type ReactNode, useState } from 'react';
import { entryName, sectionName } from './entries.js';
import type { MediaAdapter } from './media.js';
import { formatBytes, say } from './text.js';
import { MediaImage, useMediaUrl } from './widgets/media-image.js';
import { PhotoViewer } from './widgets/photo-viewer.js';
import { buttonClass } from './widgets/types.js';

/**
 * Answers, read-only, against the version they were given to.
 *
 * What a submission detail shows, what each entry in its history shows, and
 * what the review screen shows before submitting. Only questions visible for
 * these answers are listed — the same evaluation the form used — so a
 * submission from version 1 reads exactly as it did the day it was made,
 * however many versions have been published since.
 */
export interface AnswerViewProps {
  form: CompiledForm;
  answers: Answers;
  locale: string;
  media?: MediaAdapter | undefined;
  today?: string | undefined;
  /** Answers to compare with: a question whose answer differs is marked as changed. */
  previous?: Answers | undefined;
  /** Offers a "Change" button per page. */
  onChangePage?: ((pageIndex: number) => void) | undefined;
}

export function AnswerView({
  form,
  answers,
  locale,
  media,
  today,
  previous,
  onChangePage,
}: AnswerViewProps) {
  const { t } = useTranslation();
  const { visible, values, entries } = evaluateForm(
    form,
    answers,
    today === undefined ? {} : { today },
  );
  const pages = form.definition.pages.filter((page) => visible.get(page.id) === true);

  const row = (field: Field, value: unknown, changed: boolean) => (
    <div
      key={field.id}
      className="grid gap-1 px-4 py-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-4"
    >
      <dt className="text-sm text-content-muted">
        {say(field.label, locale) || field.id}
        {changed ? (
          <span className="ms-2 rounded-full bg-warning-subtle px-2 py-0.5 text-xs text-content">
            {t('submissions.detail.changed')}
          </span>
        ) : null}
      </dt>
      <dd className="min-w-0 text-sm text-content">
        <AnswerValue field={field} value={value} locale={locale} media={media} />
      </dd>
    </div>
  );

  const differs = (before: unknown, after: unknown) =>
    JSON.stringify(before ?? null) !== JSON.stringify(after ?? null);

  /** A repeatable section: its entries as a titled list, each with its own answers. */
  const entryList = (section: Section) => {
    const worked = entries.get(section.id) ?? [];
    const stored = storedEntries(answers, section.id);
    const before = previous === undefined ? undefined : storedEntries(previous, section.id);
    const removed =
      before === undefined
        ? 0
        : before.filter((entry) => !stored.some((candidate) => candidate.id === entry.id)).length;
    return (
      <>
        {worked.length === 0 ? (
          <p className="rounded-lg border border-border-subtle bg-surface px-4 py-3 text-sm text-content-muted">
            {t('fill.entries.noneAdded')}
          </p>
        ) : (
          <ol className="flex flex-col gap-3">
            {worked.map((entry, index) => {
              const own = stored.find((candidate) => candidate.id === entry.id)?.values ?? {};
              const earlier = before?.find((candidate) => candidate.id === entry.id)?.values ?? {};
              return (
                <li key={entry.id} className="flex flex-col gap-1.5">
                  <h5 className="text-sm font-medium text-content">
                    {entryName(section, entry, index, locale, t)}
                  </h5>
                  <dl className="divide-y divide-border-subtle rounded-lg border border-border-subtle bg-surface">
                    {section.fields
                      .filter(isQuestion)
                      .filter((field) => entry.visible.get(field.id) === true)
                      .map((field) =>
                        row(
                          field,
                          kept(field, own, entry.values.get(field.id)),
                          before !== undefined &&
                            differs(ownAnswer(earlier, field.id), ownAnswer(own, field.id)),
                        ),
                      )}
                  </dl>
                </li>
              );
            })}
          </ol>
        )}
        {removed === 0 ? null : (
          <p className="text-xs text-content-muted">
            {t('submissions.detail.entriesRemoved', { count: removed })}
          </p>
        )}
      </>
    );
  };

  return (
    <div className="flex flex-col gap-6 text-start">
      {pages.map((page, pageIndex) => (
        <section
          key={page.id}
          aria-label={say(page.title, locale) || t('fill.nav.page', { number: pageIndex + 1 })}
          className="flex flex-col gap-4"
        >
          {pages.length > 1 || page.title !== undefined || onChangePage !== undefined ? (
            <div className="flex items-center justify-between gap-3">
              <h3 className="text-base font-semibold text-content">
                {say(page.title, locale) || t('fill.nav.page', { number: pageIndex + 1 })}
              </h3>
              {onChangePage === undefined ? null : (
                <button
                  type="button"
                  className={buttonClass.ghost}
                  onClick={() => onChangePage(form.definition.pages.indexOf(page))}
                >
                  {t('fill.actions.change')}
                </button>
              )}
            </div>
          ) : null}
          {page.sections
            .filter((section) => visible.get(section.id) === true)
            .map((section) => (
              <div key={section.id} className="flex flex-col gap-2">
                {section.title === undefined && section.repeat === undefined ? null : (
                  <h4 className="text-sm font-semibold text-content-muted">
                    {section.repeat === undefined
                      ? say(section.title, locale)
                      : sectionName(section, locale)}
                  </h4>
                )}
                {section.repeat === undefined ? (
                  <dl className="divide-y divide-border-subtle rounded-lg border border-border-subtle bg-surface">
                    {section.fields
                      .filter(isQuestion)
                      .filter((field) => visible.get(field.id) === true)
                      .map((field) =>
                        row(
                          field,
                          kept(field, answers, values.get(field.id)),
                          previous !== undefined &&
                            differs(ownAnswer(previous, field.id), ownAnswer(answers, field.id)),
                        ),
                      )}
                  </dl>
                ) : (
                  entryList(section)
                )}
              </div>
            ))}
        </section>
      ))}
    </div>
  );
}

/**
 * A calculated answer as it was stored, when it was: the server worked it out
 * when the form was submitted, and one that reads `now` (schema version 2)
 * would come out differently if worked out again today. Otherwise — a form
 * still being filled — the value worked out from the answers.
 */
function kept(field: Field, stored: Answers, worked: unknown): unknown {
  const value = isCalculated(field) ? ownAnswer(stored, field.id) : undefined;
  return value === undefined ? worked : value;
}

function AnswerValue({
  field,
  value,
  locale,
  media,
}: {
  field: Field;
  value: unknown;
  locale: string;
  media: MediaAdapter | undefined;
}): ReactNode {
  const { t } = useTranslation();
  const label = say(field.label, locale) || field.id;

  if (!isAnswered(field, value)) {
    return <span className="text-content-muted">{t('fill.unanswered')}</span>;
  }

  if (field.type === 'job' || field.type === 'customer') {
    const parsed = recordReferenceSchema.safeParse(value);
    return parsed.success ? parsed.data.label : String(value);
  }

  switch (field.type) {
    case 'text':
    case 'barcode':
      return String(value);
    case 'long_text':
      return <span className="whitespace-pre-wrap">{String(value)}</span>;
    case 'number':
    case 'decimal':
      return `${String(value)}${field.unit === undefined ? '' : ` ${field.unit}`}`;
    case 'date':
      return formatDate(`${String(value)}T12:00:00Z`, { locale, timeZone: 'UTC' });
    case 'time':
      return String(value);
    case 'datetime':
      return formatDateTime(String(value), { locale });
    case 'dropdown':
    case 'radio': {
      const option = field.options.find((candidate) => candidate.value === value);
      return option === undefined ? String(value) : say(option.label, locale);
    }
    case 'multi_select':
      return formatList(
        (value as string[]).map((chosen) => {
          const option = field.options.find((candidate) => candidate.value === chosen);
          return option === undefined ? chosen : say(option.label, locale);
        }),
        { locale },
      );
    case 'checkbox':
      return value === true ? t('fill.ticked') : t('fill.notTicked');
    case 'yes_no':
      return value === 'yes'
        ? t('fill.yes')
        : value === 'no'
          ? t('fill.no')
          : t('fill.notApplicable');
    case 'rating':
      return t('fill.rating', { value: Number(value), scale: field.scale });
    case 'signature': {
      const parsed = mediaReferenceSchema.safeParse(value);
      return parsed.success && media !== undefined ? (
        <MediaImage
          media={media}
          reference={parsed.data}
          alt={t('fill.signature.image', { question: label })}
          className="h-20 rounded-md border border-border-subtle bg-white"
        />
      ) : null;
    }
    case 'photo':
    case 'file': {
      const references = (value as unknown[]).flatMap((item) => {
        const parsed = mediaReferenceSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      });
      return media !== undefined && field.type === 'photo' ? (
        <PhotoList media={media} photos={references} label={label} />
      ) : (
        <ul className="flex flex-wrap gap-2">
          {references.map((reference, index) => (
            <li key={`${reference.mediaId}-${String(index)}`}>
              {media === undefined ? null : (
                <FileLink
                  media={media}
                  reference={reference}
                  name={t('fill.files.file', { number: index + 1 })}
                  locale={locale}
                />
              )}
            </li>
          ))}
        </ul>
      );
    }
    case 'gps': {
      const parsed = geoPointSchema.safeParse(value);
      if (!parsed.success) {
        return null;
      }
      return (
        <>
          {t('fill.gps.value', {
            latitude: parsed.data.latitude,
            longitude: parsed.data.longitude,
          })}
          {parsed.data.accuracyMeters === undefined
            ? ''
            : ` ${t('fill.gps.within', { meters: parsed.data.accuracyMeters })}`}
        </>
      );
    }
  }
}

/** A question's photos as thumbnails; pressing one opens it large, beside the others. */
function PhotoList({
  media,
  photos,
  label,
}: {
  media: MediaAdapter;
  photos: readonly MediaReference[];
  label: string;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<number | null>(null);
  return (
    <>
      <ul className="flex flex-wrap gap-2">
        {photos.map((reference, index) => (
          <li key={`${reference.mediaId}-${String(index)}`}>
            <button
              type="button"
              className="block rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              aria-label={t('fill.photoViewer.openPhoto', {
                question: label,
                number: index + 1,
              })}
              onClick={() => setOpen(index)}
            >
              <MediaImage
                media={media}
                reference={reference}
                alt=""
                className="size-20 cursor-zoom-in rounded-md border border-border-subtle object-cover"
              />
            </button>
          </li>
        ))}
      </ul>
      {open === null ? null : (
        <PhotoViewer
          media={media}
          photos={photos}
          start={open}
          label={label}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  );
}

function FileLink({
  media,
  reference,
  name,
  locale,
}: {
  media: MediaAdapter;
  reference: { mediaId: string; contentType: string; byteSize: number };
  name: string;
  locale: string;
}) {
  const { t } = useTranslation();
  const url = useMediaUrl(media, reference);
  const details = t('fill.files.details', {
    type: reference.contentType,
    size: formatBytes(reference.byteSize, locale),
  });
  return url === undefined ? (
    <span>
      {name} ({details})
    </span>
  ) : (
    <a href={url} target="_blank" rel="noreferrer noopener" className="text-accent underline">
      {t('fill.files.open', { name })} ({details})
    </a>
  );
}
