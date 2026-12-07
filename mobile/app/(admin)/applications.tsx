import { useInfiniteQuery, useMutation } from '@tanstack/react-query';
import { useCallback, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, RefreshControl, View } from 'react-native';

import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  FilterChips,
  Input,
  SCREEN_GUTTER,
  Screen,
  Sheet,
  SkeletonList,
  StatTile,
  Text,
} from '@/src/components/ui';
import { announce } from '@/src/hooks/useA11y';
import { useToast } from '@/src/hooks/useToast';
import { api } from '@/src/services/api';
import { useTheme } from '@/src/theme/ThemeProvider';
import type {
  ApplicationAccountResponse,
  StudentApplication,
  StudentApplicationsResponse,
} from '@/src/types/admin';

// Pending applications to act on, and converted ones whose sign-in details
// may need sending again.
const LISTS = ['PENDING', 'CONVERTED'] as const;
type ApplicationList = (typeof LISTS)[number];

const formatDate = (value: string) =>
  new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(value));

export default function AdminApplicationsScreen() {
  const { colors } = useTheme();
  const toast = useToast();
  const [refreshing, setRefreshing] = useState(false);
  const [selected, setSelected] = useState<StudentApplication | null>(null);
  const [pendingReviewId, setPendingReviewId] = useState<string | null>(null);
  const [pendingResendId, setPendingResendId] = useState<string | null>(null);
  const [pendingConfirmationId, setPendingConfirmationId] = useState<string | null>(null);
  const [list, setList] = useState<ApplicationList>('PENDING');
  // The roll number is assigned by the server, so the form has no field for it.
  const [form, setForm] = useState({ department: '', semester: '', section: '' });

  // Read a page at a time as the list scrolls, so every converted account,
  // however old, can still be found and sent its sign-in details again.
  const query = useInfiniteQuery({
    queryKey: ['admin', 'applications', list],
    queryFn: async ({ pageParam }) =>
      (
        await api.get<StudentApplicationsResponse>('/admin/student-applications', {
          params: { status: list, page: pageParam, limit: 50 },
        })
      ).data,
    initialPageParam: 1,
    getNextPageParam: (lastPage) =>
      lastPage.page * lastPage.limit < lastPage.total ? lastPage.page + 1 : undefined,
  });
  const applications = useMemo(
    () => query.data?.pages.flatMap((page) => page.applications) ?? [],
    [query.data?.pages],
  );
  const total = query.data?.pages[0]?.total;

  const resendMutation = useMutation({
    mutationFn: async (id: string) =>
      (await api.post<{ message: string }>(`/admin/student-applications/${id}/resend-credentials`)).data,
    onMutate: (id) => setPendingResendId(id),
    onError: (error) => toast.error(error, 'Could not resend the sign-in details.'),
    onSuccess: (data) => toast.success(data?.message || 'Sign-in details sent again.'),
    onSettled: () => setPendingResendId(null),
  });

  // An unconfirmed application becomes an account only once its owner
  // confirms it; this sends them the link again.
  const confirmationMutation = useMutation({
    mutationFn: async (id: string) =>
      (await api.post<{ message: string; emailSent: boolean }>(`/admin/student-applications/${id}/request-confirmation`)).data,
    onMutate: (id) => setPendingConfirmationId(id),
    onError: (error) => toast.error(error, 'Could not send the confirmation link.'),
    onSuccess: (data) => {
      if (data?.emailSent) toast.success(data.message);
      else toast.showError(data?.message || 'The confirmation email could not be delivered.');
    },
    onSettled: () => setPendingConfirmationId(null),
  });

  const reviewMutation = useMutation({
    mutationFn: async (id: string) =>
      api.patch(`/admin/student-applications/${id}/status`, { status: 'REVIEWED' }),
    onMutate: (id) => setPendingReviewId(id),
    onError: (error) => toast.error(error, 'Could not mark the application as reviewed.'),
    onSuccess: async () => {
      await query.refetch();
      toast.success('Application marked as reviewed.');
    },
    onSettled: () => setPendingReviewId(null),
  });

  const createMutation = useMutation({
    mutationFn: async () => {
      if (!selected) {
        return null;
      }

      return (
        await api.post<ApplicationAccountResponse>(`/admin/student-applications/${selected.id}/create-account`, {
          department: form.department.trim() || selected.preferredDepartment,
          semester: Number(form.semester || selected.preferredSemester),
          section: form.section.trim() || selected.preferredSection || '',
        })
      ).data;
    },
    onError: (error) => toast.error(error, 'Could not create the student account.'),
    onSuccess: async (data) => {
      setSelected(null);
      await query.refetch();
      if (!data) return;
      // The roll number the server assigned, and whether the welcome email
      // went out: if it did not, it can be sent again from Converted.
      const rollNumber = data.user?.rollNumber ? ` Roll number ${data.user.rollNumber}.` : '';
      if (data.welcomeEmailSent) {
        toast.success(`Student account created.${rollNumber}`);
        announce(`Student account created.${rollNumber}`);
      } else {
        toast.showError(`Account created, but the welcome email was not delivered.${rollNumber} Resend it from Converted.`);
        announce('Account created, but the welcome email was not delivered');
      }
    },
  });

  const openCreate = (application: StudentApplication) => {
    setSelected(application);
    setForm({
      department: application.preferredDepartment,
      semester: String(application.preferredSemester),
      section: application.preferredSection ?? '',
    });
  };

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await query.refetch();
    } finally {
      setRefreshing(false);
    }
  }, [query]);

  const canCreate = Number(form.semester) > 0;

  return (
    <>
      <Screen
        header={{
          title: 'Applications',
          subtitle: total !== undefined ? `${total} ${list === 'PENDING' ? 'pending' : 'converted'}` : 'Student intake requests.',
          showBack: false,
        }}
        padded={false}
        scroll={false}
      >
        <FlatList
          contentContainerStyle={{
            gap: 12,
            paddingHorizontal: SCREEN_GUTTER,
            paddingTop: 8,
            paddingBottom: 32,
            flexGrow: 1,
          }}
          data={applications}
          ListFooterComponent={
            query.isFetchingNextPage ? (
              <View accessibilityLabel="Loading more applications" style={{ paddingVertical: 20 }}>
                <ActivityIndicator color={colors.primaryText} />
              </View>
            ) : null
          }
          onEndReached={() => {
            if (query.hasNextPage && !query.isFetchingNextPage) {
              void query.fetchNextPage();
            }
          }}
          onEndReachedThreshold={0.4}
          ListHeaderComponent={
            <FilterChips
              formatLabel={(option) => (option === 'PENDING' ? 'Pending' : 'Converted')}
              label="Applications"
              onChange={setList}
              options={LISTS}
              value={list}
            />
          }
          keyExtractor={(item) => item.id}
          ListEmptyComponent={
            query.isLoading ? (
              <SkeletonList count={3} />
            ) : query.isError ? (
              <ErrorState onRetry={() => void query.refetch()} title="Could not load applications" />
            ) : (
              <EmptyState
                description={list === 'PENDING' ? 'New student intake requests will appear here.' : 'Applications turned into accounts will appear here.'}
                icon="checkmark-done-outline"
                title={list === 'PENDING' ? 'No pending applications' : 'No converted applications'}
              />
            )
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
          renderItem={({ item }) => (
            <Card padding="lg">
              <Text numberOfLines={1} variant="subheading">
                {item.fullName}
              </Text>
              <Text numberOfLines={1} style={{ marginTop: 3 }} tone="muted" variant="caption">
                {item.email}
                {item.phone ? ` · ${item.phone}` : ''}
              </Text>

              <View style={{ flexDirection: 'row', gap: 10, marginTop: 16 }}>
                <StatTile icon="business-outline" label="Department" value={item.preferredDepartment} />
                <StatTile icon="layers-outline" label="Semester" value={item.preferredSemester} />
                <StatTile icon="grid-outline" label="Section" value={item.preferredSection ?? '—'} />
              </View>

              <Text style={{ marginTop: 12 }} tone="subtle" variant="caption">
                Applied {formatDate(item.createdAt)}
                {item.status !== 'CONVERTED' && !item.emailConfirmedAt ? ' · Email not confirmed yet' : ''}
              </Text>

              {item.status === 'CONVERTED' ? (
                <View style={{ marginTop: 16 }}>
                  <Button
                    accessibilityHint={`Sends ${item.fullName} their sign-in details again`}
                    accessibilityLabel={`Resend sign-in details to ${item.fullName}`}
                    label="Resend sign-in details"
                    loading={pendingResendId === item.id}
                    onPress={() => resendMutation.mutate(item.id)}
                    size="sm"
                    variant="secondary"
                  />
                </View>
              ) : (
              <View style={{ flexDirection: 'row', gap: 10, marginTop: 16 }}>
                <View style={{ flex: 1 }}>
                  <Button
                    accessibilityHint={`Marks ${item.fullName}'s application as reviewed`}
                    accessibilityLabel={`Mark ${item.fullName} as reviewed`}
                    label="Mark reviewed"
                    loading={pendingReviewId === item.id}
                    onPress={() => reviewMutation.mutate(item.id)}
                    size="sm"
                    variant="secondary"
                  />
                </View>
                <View style={{ flex: 1 }}>
                  {item.emailConfirmedAt ? (
                    <Button
                      accessibilityHint={`Opens the account form for ${item.fullName}`}
                      accessibilityLabel={`Create account for ${item.fullName}`}
                      label="Create account"
                      onPress={() => openCreate(item)}
                      size="sm"
                    />
                  ) : (
                    <Button
                      accessibilityHint={`Emails ${item.fullName} a link to confirm the application; an account can be created once they do`}
                      accessibilityLabel={`Send ${item.fullName} a confirmation link`}
                      label="Send confirm link"
                      loading={pendingConfirmationId === item.id}
                      onPress={() => confirmationMutation.mutate(item.id)}
                      size="sm"
                    />
                  )}
                </View>
              </View>
              )}
            </Card>
          )}
          showsVerticalScrollIndicator={false}
        />
      </Screen>

      <Sheet
        footer={
          <Button
            disabled={!canCreate}
            icon="person-add-outline"
            label="Create student account"
            loading={createMutation.isPending}
            onPress={() => createMutation.mutate()}
          />
        }
        onClose={() => setSelected(null)}
        subtitle={selected ? `${selected.fullName} · ${selected.email}` : undefined}
        title="Create account"
        visible={Boolean(selected)}
      >
        <Text tone="muted" variant="caption">
          The roll number is assigned when the account is created.
        </Text>

        <Input
          icon="business-outline"
          label="Department"
          onChangeText={(department) => setForm((current) => ({ ...current, department }))}
          placeholder="Department"
          value={form.department}
        />

        <View style={{ flexDirection: 'row', gap: 12 }}>
          <View style={{ flex: 1 }}>
            <Input
              icon="layers-outline"
              keyboardType="number-pad"
              label="Semester"
              onChangeText={(semester) =>
                setForm((current) => ({ ...current, semester: semester.replace(/[^0-9]/g, '') }))
              }
              placeholder="1"
              required
              value={form.semester}
            />
          </View>
          <View style={{ flex: 1 }}>
            <Input
              autoCapitalize="characters"
              icon="grid-outline"
              label="Section"
              onChangeText={(section) => setForm((current) => ({ ...current, section }))}
              placeholder="A"
              value={form.section}
            />
          </View>
        </View>
      </Sheet>
    </>
  );
}
