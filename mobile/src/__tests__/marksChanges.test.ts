import { describe, expect, it } from '@jest/globals';

import type { InstructorMark } from '@/src/types/instructorOps';
import { buildMarksChanges, getStoredTotalMarks, reconcileMarksForm } from '@/src/utils/marksChanges';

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

describe('reloading marks after a save that only partly succeeded', () => {
  it('shows what was created as stored and keeps the edit still to be sent', () => {
    // s1 had 40 and was edited to 45 (the update failed); s2 was new and
    // created as 20 before the failure.
    const previousStoredValues = { s1: '40', s2: '' };
    const currentValues = { s1: '45', s2: '20' };
    const storedValues = { s1: '40', s2: '20' };

    const form = reconcileMarksForm({ studentIds: ['s1', 's2'], storedValues, previousStoredValues, currentValues, keepEdits: true });
    expect(form).toEqual({ s1: '45', s2: '20' });

    const existingMarks = new Map([['s1', mark('s1', 40)], ['s2', mark('s2', 20)]]);
    // The retry sends only the outstanding edit, never the created mark again.
    expect(buildMarksChanges({ studentIds: ['s1', 's2'], marksByStudent: form, existingMarks })).toEqual({
      newEntries: [],
      updates: [{ id: 'mark-s1', obtainedMarks: 45, remarks: 'good' }],
    });
  });

  it('shows the stored marks when another subject or exam is chosen', () => {
    const form = reconcileMarksForm({
      studentIds: ['s1'],
      storedValues: { s1: '12' },
      previousStoredValues: { s1: '40' },
      currentValues: { s1: '45' },
      keepEdits: false,
    });
    expect(form).toEqual({ s1: '12' });
  });
});
