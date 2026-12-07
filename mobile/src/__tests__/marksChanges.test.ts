import { describe, expect, it } from '@jest/globals';

import type { InstructorMark } from '@/src/types/instructorOps';
import { buildMarksChanges, getStoredTotalMarks } from '@/src/utils/marksChanges';

const mark = (studentId: string, obtainedMarks: number, extra: Partial<InstructorMark> = {}): InstructorMark => ({
  id: `mark-${studentId}`,
  studentId,
  subjectId: 'subject-1',
  examType: 'INTERNAL',
  totalMarks: 50,
  obtainedMarks,
  grade: 'A',
  gradePoint: 4,
  remarks: 'good',
  isPublished: true,
  ...extra,
});

describe('marks changes', () => {
  const existingMarks = new Map([['s1', mark('s1', 40)], ['s2', mark('s2', 30)]]);

  it('sends nothing when the loaded marks are saved unchanged, so they stay published', () => {
    const changes = buildMarksChanges({ studentIds: ['s1', 's2'], marksByStudent: { s1: '40', s2: '30' }, existingMarks });
    expect(changes).toEqual({ newEntries: [], updates: [] });
  });

  it('sends only the edited mark and new entries', () => {
    const changes = buildMarksChanges({
      studentIds: ['s1', 's2', 's3', 's4'],
      marksByStudent: { s1: '40', s2: '35', s3: '20', s4: '' },
      existingMarks,
    });
    expect(changes.updates).toEqual([{ id: 'mark-s2', obtainedMarks: 35, remarks: 'good' }]);
    expect(changes.newEntries).toEqual([{ studentId: 's3', obtainedMarks: 20 }]);
  });

  it('never clears a stored mark from a blank entry', () => {
    const changes = buildMarksChanges({ studentIds: ['s1'], marksByStudent: { s1: '' }, existingMarks });
    expect(changes).toEqual({ newEntries: [], updates: [] });
  });

  it('takes the exam total from the stored marks', () => {
    expect(getStoredTotalMarks([mark('s1', 40)])).toBe(50);
    expect(getStoredTotalMarks([])).toBeNull();
    expect(getStoredTotalMarks(undefined)).toBeNull();
  });
});
