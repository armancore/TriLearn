import { useMutation, useQuery } from '@tanstack/react-query';
import { useNetInfo } from '@react-native-community/netinfo';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, RefreshControl, TextInput, View } from 'react-native';

import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  InlineNotice,
  SCREEN_GUTTER,
  Screen,
  Select,
  SkeletonList,
  Text,
} from '@/src/components/ui';
import { announce } from '@/src/hooks/useA11y';
import { useToast } from '@/src/hooks/useToast';
import { api } from '@/src/services/api';
import { useTheme } from '@/src/theme/ThemeProvider';
import { MAX_FONT_SCALE, MIN_TOUCH_TARGET, radius } from '@/src/theme/tokens';
import type {
  BulkMarksPayload,
  EnrolledStudent,
  SubjectMarksResponse,
  SubjectStudentsResponse,
} from '@/src/types/instructorOps';
import type { ExamType } from '@/src/types/marks';
import type { Subject, SubjectsResponse } from '@/src/types/subject';
import { fetchAllPages } from '@/src/utils/fetchAllPages';
import { buildMarksChanges, getStoredTotalMarks, reconcileMarksForm } from '@/src/utils/marksChanges';

const EXAM_TYPES: ExamType[] = ['INTERNAL', 'MIDTERM', 'FINAL', 'PREBOARD', 'PRACTICAL'];

const titleCase = (value: string) => value.charAt(0) + value.slice(1).toLowerCase();

const getSubjects = async (): Promise<Subject[]> => {
  const response = await api.get<Subject[] | SubjectsResponse>('/subjects');
  return Array.isArray(response.data) ? response.data : response.data.subjects;
};

export default function InstructorMarksScreen() {
  const { colors } = useTheme();
  const toast = useToast();
  const { isConnected } = useNetInfo();
  const isOffline = isConnected === false;

  const [selectedSubject, setSelectedSubject] = useState<Subject | null>(null);
  const [examType, setExamType] = useState<ExamType>('INTERNAL');
  const [totalMarks, setTotalMarks] = useState('100');
  const [marksByStudent, setMarksByStudent] = useState<Record<string, string>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [validationError, setValidationError] = useState('');

  const subjectsQuery = useQuery({ queryKey: ['subjects', 'instructor'], queryFn: getSubjects });

  useEffect(() => {
    if (!selectedSubject && subjectsQuery.data?.[0]) {
      setSelectedSubject(subjectsQuery.data[0]);
    }
  }, [selectedSubject, subjectsQuery.data]);

  const studentsQuery = useQuery({
    queryKey: ['marks', 'subject', selectedSubject?.id, 'students'],
    queryFn: async () =>
      (await api.get<SubjectStudentsResponse>(`/marks/subject/${selectedSubject?.id}/students`)).data,
    enabled: Boolean(selectedSubject),
  });

  const marksQuery = useQuery({
    queryKey: ['marks', 'subject', selectedSubject?.id, examType],
    // Every stored mark for the exam, not just the first page: a student past
    // it would otherwise look ungraded and be sent as a duplicate.
    queryFn: async (): Promise<Pick<SubjectMarksResponse, 'marks'>> => ({
      marks: await fetchAllPages<SubjectMarksResponse['marks'][number]>(`/marks/subject/${selectedSubject?.id}`, 'marks', { examType }),
    }),
    enabled: Boolean(selectedSubject),
  });

  const existingMarksMap = useMemo(
    () => new Map((marksQuery.data?.marks ?? []).map((mark) => [mark.studentId, mark])),
    [marksQuery.data?.marks],
  );

  // Marks already stored for this exam fix its total: an edit cannot change
  // it, so the field shows the stored value and is locked.
  const storedTotalMarks = getStoredTotalMarks(marksQuery.data?.marks);
  useEffect(() => {
    if (storedTotalMarks !== null) setTotalMarks(String(storedTotalMarks));
  }, [storedTotalMarks]);

  const loadedMarksRef = useRef<{ selection: string; stored: Record<string, string> }>({ selection: '', stored: {} });
  useEffect(() => {
    const students = studentsQuery.data?.students ?? [];
    const storedValues: Record<string, string> = {};
    for (const student of students) {
      const existing = existingMarksMap.get(student.id);
      storedValues[student.id] = existing ? String(existing.obtainedMarks) : '';
    }

    const selection = `${selectedSubject?.id ?? ''}:${examType}`;
    const sameSelection = loadedMarksRef.current.selection === selection;
    const previousStoredValues = loadedMarksRef.current.stored;
    setMarksByStudent((currentValues) => reconcileMarksForm({
      studentIds: students.map((student) => student.id),
      storedValues,
      previousStoredValues,
      currentValues,
      keepEdits: sameSelection,
    }));
    loadedMarksRef.current = { selection, stored: storedValues };
    if (!sameSelection) setValidationError('');
  }, [examType, existingMarksMap, selectedSubject?.id, studentsQuery.data?.students]);

  const parsedTotalMarks = Number.parseInt(totalMarks, 10);
  const totalMarksValid = !Number.isNaN(parsedTotalMarks) && parsedTotalMarks > 0;

  const validateEntries = useCallback(() => {
    if (!selectedSubject) return 'Select a subject first.';
    if (!totalMarksValid) return 'Total marks must be a positive number.';

    for (const student of studentsQuery.data?.students ?? []) {
      const rawValue = marksByStudent[student.id];
      if (!rawValue) continue;

      const value = Number.parseInt(rawValue, 10);
      const total = existingMarksMap.get(student.id)?.totalMarks ?? parsedTotalMarks;
      if (Number.isNaN(value) || value < 0) return `Enter valid marks for ${student.name}.`;
      if (value > total) return `${student.name} has marks above the total.`;
    }

    return '';
  }, [existingMarksMap, marksByStudent, parsedTotalMarks, selectedSubject, studentsQuery.data?.students, totalMarksValid]);

  // After a failed save, part of it may be stored already. Saving again is
  // held until the stored marks are reloaded, so nothing already saved is sent
  // a second time as a new mark (which the server refuses as a duplicate).
  const [reloadBeforeSave, setReloadBeforeSave] = useState(false);
  const reloadStoredMarks = useCallback(async () => {
    const reloaded = await marksQuery.refetch();
    if (!reloaded.isError) setReloadBeforeSave(false);
  }, [marksQuery]);
  const saveBlocked = reloadBeforeSave || marksQuery.isFetching;

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (saveBlocked) {
        throw new Error('Reloading the saved marks. Try again in a moment.');
      }
      const error = validateEntries();
      if (error) {
        throw new Error(error);
      }

      if (!selectedSubject) {
        return false;
      }

      const { newEntries, updates } = buildMarksChanges({
        studentIds: (studentsQuery.data?.students ?? []).map((student) => student.id),
        marksByStudent,
        existingMarks: existingMarksMap,
      });
      if (newEntries.length === 0 && updates.length === 0) {
        return false;
      }

      if (newEntries.length > 0) {
        await api.post('/marks/bulk', {
          subjectId: selectedSubject.id,
          examType,
          totalMarks: storedTotalMarks ?? parsedTotalMarks,
          entries: newEntries,
        } satisfies BulkMarksPayload);
      }

      await Promise.all(updates.map(({ id, obtainedMarks, remarks }) => api.put(`/marks/${id}`, { obtainedMarks, remarks })));
      return true;
    },
    onMutate: () => setValidationError(''),
    onError: (error) => {
      const message = error instanceof Error ? error.message : 'Could not save marks.';
      setValidationError(message);
      toast.error(error, message);
      // Part of the save may have gone through (new marks are created before
      // edits are sent). Reload what is stored: what was saved then shows as
      // stored, and the edits still outstanding stay in the form to retry.
      // Saving stays off until that reload succeeds.
      setReloadBeforeSave(true);
      void reloadStoredMarks();
    },
    onSuccess: async (saved) => {
      if (!saved) {
        toast.showInfo('No changes to save.');
        return;
      }
      await marksQuery.refetch();
      toast.success('Marks saved.');
      announce('Marks saved');
    },
  });

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([subjectsQuery.refetch(), studentsQuery.refetch(), reloadStoredMarks()]);
    } finally {
      setRefreshing(false);
    }
  }, [reloadStoredMarks, studentsQuery, subjectsQuery]);

  const isLoading = subjectsQuery.isLoading || studentsQuery.isLoading || marksQuery.isLoading;
  const enteredCount = Object.values(marksByStudent).filter((value) => value.length > 0).length;

  if (subjectsQuery.isError) {
    return (
      <Screen header={{ title: 'Marks', showBack: false }}>
        <ErrorState onRetry={() => void subjectsQuery.refetch()} title="Could not load your subjects" />
      </Screen>
    );
  }

  return (
    <Screen
      footer={
        <>
          <Button
            accessibilityHint={`Saves marks for ${enteredCount} students`}
            disabled={isOffline || !totalMarksValid || saveBlocked}
            icon="save-outline"
            label="Save all marks"
            loading={saveMutation.isPending}
            onPress={() => saveMutation.mutate()}
          />
          {isOffline ? (
            <Text center style={{ marginTop: 8 }} tone="warning" variant="caption">
              Saving is unavailable while offline.
            </Text>
          ) : reloadBeforeSave && !marksQuery.isFetching ? (
            <Text center style={{ marginTop: 8 }} tone="warning" variant="caption">
              Could not reload the saved marks. Pull down to refresh before saving again.
            </Text>
          ) : null}
        </>
      }
      header={{ title: 'Marks entry', subtitle: 'Enter an exam’s marks and save the class at once.', showBack: false }}
      padded={false}
      scroll={false}
    >
      <FlatList
        contentContainerStyle={{
          gap: 10,
          paddingHorizontal: SCREEN_GUTTER,
          paddingTop: 8,
          paddingBottom: 24,
          flexGrow: 1,
        }}
        data={studentsQuery.data?.students ?? []}
        keyboardShouldPersistTaps="handled"
        keyExtractor={(item) => item.id}
        ListEmptyComponent={
          isLoading ? (
            <SkeletonList count={4} lines={1} />
          ) : (
            <EmptyState
              description="Students enrolled in this subject will appear here."
              icon="people-outline"
              title="No enrolled students"
            />
          )
        }
        ListHeaderComponent={
          <View style={{ gap: 12, paddingBottom: 6 }}>
            <Select
              icon="book-outline"
              label="Subject"
              onChange={(id) =>
                setSelectedSubject(subjectsQuery.data?.find((subject) => subject.id === id) ?? null)
              }
              options={(subjectsQuery.data ?? []).map((subject) => ({
                value: subject.id,
                label: subject.name,
                description: `${subject.code} · Semester ${subject.semester}`,
              }))}
              placeholder="Select a subject"
              value={selectedSubject?.id ?? null}
            />

            <View style={{ flexDirection: 'row', gap: 12 }}>
              <View style={{ flex: 1 }}>
                <Select
                  icon="school-outline"
                  label="Exam type"
                  onChange={setExamType}
                  options={EXAM_TYPES.map((type) => ({ value: type, label: titleCase(type) }))}
                  value={examType}
                />
              </View>

              <View
                style={{
                  width: 116,
                  justifyContent: 'center',
                  paddingHorizontal: 14,
                  paddingVertical: 12,
                  borderRadius: radius.md,
                  borderWidth: 1,
                  borderColor: totalMarksValid ? colors.border : colors.danger,
                  backgroundColor: colors.surface,
                }}
              >
                <Text tone="subtle" uppercase variant="label">
                  Total
                </Text>
                <TextInput
                  accessibilityHint={storedTotalMarks !== null ? 'Set by the marks already saved for this exam' : undefined}
                  accessibilityLabel="Total marks for this exam"
                  editable={storedTotalMarks === null}
                  keyboardType="number-pad"
                  maxFontSizeMultiplier={MAX_FONT_SCALE}
                  onChangeText={(value) => setTotalMarks(value.replace(/[^0-9]/g, ''))}
                  style={{ marginTop: 2, fontSize: 15, fontWeight: '600', color: colors.text, paddingVertical: 4 }}
                  value={totalMarks}
                />
              </View>
            </View>

            {validationError ? (
              <InlineNotice title={validationError} tone="danger" />
            ) : (
              <Text tone="subtle" variant="caption">
                {enteredCount} of {studentsQuery.data?.students.length ?? 0} students have marks entered.
              </Text>
            )}
          </View>
        }
        refreshControl={
          <RefreshControl
            colors={[colors.primaryText]}
            onRefresh={onRefresh}
            progressBackgroundColor={colors.surface}
            refreshing={refreshing}
            tintColor={colors.primaryText}
          />
        }
        renderItem={({ item }: { item: EnrolledStudent }) => {
          const existingMark = existingMarksMap.get(item.id);
          const value = marksByStudent[item.id] ?? '';
          const numericValue = Number.parseInt(value, 10);
          const isOverTotal = !Number.isNaN(numericValue) && totalMarksValid && numericValue > parsedTotalMarks;

          return (
            <Card padding="md">
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                <View style={{ flex: 1 }}>
                  <Text numberOfLines={1} variant="bodyStrong">
                    {item.name}
                  </Text>
                  <Text style={{ marginTop: 2 }} tone="muted" variant="caption">
                    {item.rollNumber}
                  </Text>
                </View>

                {existingMark ? <Badge label={existingMark.grade} tone="info" /> : null}

                <View
                  style={{
                    width: 92,
                    height: MIN_TOUCH_TARGET,
                    flexDirection: 'row',
                    alignItems: 'center',
                    paddingHorizontal: 10,
                    borderRadius: radius.md,
                    borderWidth: isOverTotal ? 2 : 1,
                    borderColor: isOverTotal ? colors.danger : colors.border,
                    backgroundColor: colors.surfaceMuted,
                  }}
                >
                  <TextInput
                    accessibilityHint={`Out of ${totalMarks} marks`}
                    accessibilityLabel={`Marks for ${item.name}`}
                    keyboardType="number-pad"
                    maxFontSizeMultiplier={MAX_FONT_SCALE}
                    onChangeText={(next) =>
                      setMarksByStudent((current) => ({ ...current, [item.id]: next.replace(/[^0-9]/g, '') }))
                    }
                    placeholder="—"
                    placeholderTextColor={colors.textSubtle}
                    style={{ flex: 1, fontSize: 15, fontWeight: '700', color: colors.text, textAlign: 'right' }}
                    value={value}
                  />
                  <Text style={{ marginLeft: 4 }} tone="subtle" variant="caption">
                    /{totalMarks || '—'}
                  </Text>
                </View>
              </View>
            </Card>
          );
        }}
        showsVerticalScrollIndicator={false}
      />
    </Screen>
  );
}
