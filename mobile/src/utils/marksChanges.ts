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
