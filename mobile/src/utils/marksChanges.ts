import type { BulkMarksPayload, InstructorMark } from '@/src/types/instructorOps';

export type MarksChanges = {
  newEntries: BulkMarksPayload['entries'];
  updates: { id: string; obtainedMarks: number; remarks: string }[];
};

/**
 * What a save has to send: new marks for students without one, and an edit
 * only for a stored mark whose obtained marks were actually changed.
 *
 * An edit unpublishes the mark on the server, so a mark the instructor did not
 * touch is never resent. A blank entry never removes a stored mark.
 */
export const buildMarksChanges = ({
  studentIds,
  marksByStudent,
  existingMarks,
}: {
  studentIds: string[];
  marksByStudent: Record<string, string>;
  existingMarks: Map<string, InstructorMark>;
}): MarksChanges => {
  const changes: MarksChanges = { newEntries: [], updates: [] };

  for (const studentId of studentIds) {
    const rawValue = marksByStudent[studentId];
    if (!rawValue) continue;

    const obtainedMarks = Number.parseInt(rawValue, 10);
    const existingMark = existingMarks.get(studentId);

    if (!existingMark) {
      changes.newEntries.push({ studentId, obtainedMarks });
    } else if (existingMark.obtainedMarks !== obtainedMarks) {
      changes.updates.push({ id: existingMark.id, obtainedMarks, remarks: existingMark.remarks ?? '' });
    }
  }

  return changes;
};

/** The exam's stored denominator, once any mark for it exists. */
export const getStoredTotalMarks = (marks: InstructorMark[] | undefined): number | null => (
  marks && marks.length > 0 ? marks[0].totalMarks : null
);

/**
 * The form's values once the stored marks are (re)loaded. On a new subject or
 * exam the form shows the stored marks. On a reload of the same one, after a
 * save that only partly succeeded for instance, a value the instructor has
 * changed since the last load is kept, and every other value follows what is
 * now stored: a mark created by that save shows as stored, and only the
 * edits still outstanding are sent again.
 */
export const reconcileMarksForm = ({
  studentIds,
  storedValues,
  previousStoredValues,
  currentValues,
  keepEdits,
}: {
  studentIds: string[];
  storedValues: Record<string, string>;
  previousStoredValues: Record<string, string>;
  currentValues: Record<string, string>;
  keepEdits: boolean;
}): Record<string, string> => {
  const next: Record<string, string> = {};
  for (const studentId of studentIds) {
    const stored = storedValues[studentId] ?? '';
    const current = currentValues[studentId];
    const edited = keepEdits && current !== undefined && current !== (previousStoredValues[studentId] ?? '');
    next[studentId] = edited ? current : stored;
  }
  return next;
};
