import type { TenantTransaction } from '@integr8/db';
import { type CompiledForm, mediaReferences } from '@integr8/form-engine';
import type { ErrorDetail } from '../http/errors.js';

/**
 * Where an answer is in the body: `body.answers.make`, or inside an entry of a
 * repeatable section (P13b), `body.answers.appliances[0192f3a4-…].make`.
 */
export function answerPath(field: string, entry?: { section: string; id: string }): string {
  return entry === undefined
    ? `body.answers.${field}`
    : `body.answers.${entry.section}[${entry.id}].${field}`;
}

/**
 * The files these answers name that were never uploaded, or that were uploaded
 * as something else. Shared by the submit routes and the month's end (P49),
 * which waits for a file still on its way rather than closing without it.
 */
export async function mediaProblems(
  tx: TenantTransaction,
  compiled: CompiledForm,
  answers: Record<string, unknown>,
): Promise<ErrorDetail[]> {
  const details: ErrorDetail[] = [];
  const references = mediaReferences(compiled.definition, answers);
  const stored = new Map(
    (await tx.files.findMany(references.map((reference) => reference.media.mediaId))).map(
      (file) => [file.id, file],
    ),
  );
  for (const { field, media, entry } of references) {
    const found = stored.get(media.mediaId);
    const section = compiled.elements.get(field)?.entries;
    const at = answerPath(
      field,
      entry === undefined || section === undefined ? undefined : { section, id: entry },
    );
    if (found?.deletedAt !== null) {
      details.push({
        field: at,
        code: 'media_not_found',
        message: `"${field}" refers to a file that was not uploaded.`,
      });
    } else if (found.contentType !== media.contentType || found.byteSize !== media.byteSize) {
      details.push({
        field: at,
        code: 'media_mismatch',
        message: `"${field}" describes its file differently from what was uploaded.`,
      });
    }
  }
  return details;
}
