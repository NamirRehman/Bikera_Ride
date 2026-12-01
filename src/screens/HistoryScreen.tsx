import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Pressable, Text, View, StyleSheet, ScrollView, FlatList, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { useNavigation } from '@react-navigation/native';

import { Screen } from '../components/Screen';
import { Card } from '../components/Card';
import { SectionHeader } from '../components/SectionHeader';
import { colors } from '../theme/tokens';
import { useAuth } from '../contexts/AuthContext';
import { fetchHistoryEarnings } from '../services/rideMatch';
import { requireRiderIdentity } from '../services/integration-utils';
import { listLocalRides, type LocalRideSummary } from '../services/rideFiles';
import {
  buildRideHistory, filterRideHistory, fetchSessionHistory, fetchRouteHistory, fetchSavedSummaryHistory,
  HISTORY_STATUS_LABELS, type HistoryRide, type HistorySource, type ActivityFilter,
} from '../services/ride-history';
import { useCachedData } from '../hooks/useCachedData';
import { LoadingBlock } from '../components/LoadingBlock';
import { ListSkeleton } from '../components/ListSkeleton';
import { GuestBanner } from '../components/GuestBanner';
import { PressableScale } from '../components/motion';
import { formatDistanceKm, formatImeraTokens, formatXP } from '../utils/formatStats';
import { VerifiedRidesPanel } from '../components/verified-rides-panel';

type TimeFilter = 'week' | 'month' | 'year';
const HISTORY_PAGE_SIZE = 20;
const PERIOD_DAYS = { week: 7, month: 30, year: 365 } as const;
const NO_RIDES: HistoryRide[] = [];
const NO_FILES: LocalRideSummary[] = [];

export function HistoryScreen() {
  const navigation = useNavigation<any>();
  const { principal, isGuest, getIdentity } = useAuth();
  const owner = principal || '';
  const canSync = !!principal && !isGuest;
  const [filter, setFilter] = useState<ActivityFilter>('all');
  const [timeFilter, setTimeFilter] = useState<TimeFilter>('year');
  const [refreshing, setRefreshing] = useState(false);
  const [evidenceRefresh, setEvidenceRefresh] = useState(0);
  const [historyLimit, setHistoryLimit] = useState(HISTORY_PAGE_SIZE);

  const fetchSessions = useCallback(() => fetchSessionHistory(owner, getIdentity()), [owner, getIdentity]);
  const fetchRoutes = useCallback(() => fetchRouteHistory(owner, getIdentity(),
    Date.now() - PERIOD_DAYS[timeFilter] * 86_400_000), [owner, getIdentity, timeFilter]);
  const fetchSummaries = useCallback(() => fetchSavedSummaryHistory(owner, getIdentity()), [owner, getIdentity]);
  const fetchFiles = useCallback(async () => ({ owner, files: await listLocalRides(owner) }), [owner]);

  // Separate sources retain their cached rows if one service fails. Local rides
  // also work offline and are never sent to a canister by the history screen.
  const sessions = useCachedData({
    type: 'history', identifier: `${owner}:sessions-v2`, fetcher: fetchSessions,
    enabled: canSync, refetchOnFocus: true, refetchOnForeground: true,
    requestTimeoutMs: 30_000,
  });
  const routes = useCachedData({
    type: 'history', identifier: `${owner}:routes-v2:${timeFilter}`, fetcher: fetchRoutes,
    enabled: canSync, refetchOnFocus: true, refetchOnForeground: true,
    requestTimeoutMs: 30_000,
  });
  const summaries = useCachedData({
    type: 'history', identifier: `${owner}:summaries-v2`, fetcher: fetchSummaries,
    enabled: canSync, refetchOnFocus: true, refetchOnForeground: true,
  });
  const files = useCachedData({
    type: 'history', identifier: `${owner}:files-v2`, fetcher: fetchFiles,
    skipCache: true, tier: 'bootstrap', minRefetchIntervalMs: 0,
    refetchOnFocus: true, refetchOnForeground: true,
  });

  const fetchEarnings = useCallback(async () => {
    const identity = requireRiderIdentity(getIdentity(), owner);
    const now = Date.now();
    return { owner, ...await fetchHistoryEarnings(identity.getPrincipal(),
      now - PERIOD_DAYS[timeFilter] * 86_400_000, now, identity) };
  }, [owner, getIdentity, timeFilter]);
  const earningsQuery = useCachedData({
    type: 'history', identifier: `${owner}:earnings-v2:${timeFilter}`, fetcher: fetchEarnings,
    enabled: canSync, refetchOnFocus: true, refetchOnForeground: true,
  });
  const earnings = canSync && earningsQuery.data?.owner === owner ? earningsQuery.data : null;
  const sourceRides = (source: HistorySource | null) => canSync && source?.owner === owner ? source.rides : NO_RIDES;
  const allRides = useMemo(() => buildRideHistory(
    sourceRides(sessions.data), sourceRides(routes.data), sourceRides(summaries.data),
    files.data?.owner === owner ? files.data.files : NO_FILES, earnings?.matches,
  ), [sessions.data, routes.data, summaries.data, files.data, earnings, owner, canSync]);
  const filteredRides = useMemo(() => filterRideHistory(allRides,
    Date.now() - PERIOD_DAYS[timeFilter] * 86_400_000, filter), [allRides, timeFilter, filter]);
  const rides = filteredRides.slice(0, historyLimit);
  const distance = filteredRides.reduce((sum, ride) => sum + ride.distance, 0);
  const hasMore = filteredRides.length > historyLimit;
  const historyLoading = files.loading || (canSync && (sessions.loading || routes.loading || summaries.loading));
  const historyError = files.error || (canSync && (sessions.error || routes.error || summaries.error));
  const earningsError = canSync && earningsQuery.error;

  useEffect(() => {
    setHistoryLimit(HISTORY_PAGE_SIZE);
  }, [owner, timeFilter, filter]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    setEvidenceRefresh(value => value + 1);
    try {
      await Promise.all([sessions.refetch(), routes.refetch(), summaries.refetch(), files.refetch(), earningsQuery.refetch()]);
    } finally {
      setRefreshing(false);
    }
  }, [sessions.refetch, routes.refetch, summaries.refetch, files.refetch, earningsQuery.refetch]);

  const handleLoadMore = useCallback(() => {
    if (hasMore) setHistoryLimit(prev => prev + HISTORY_PAGE_SIZE);
  }, [hasMore]);

  const formatDate = (dateString: string) => {
    const date = new Date(dateString);
    const now = new Date();
    const diffDays = Math.floor((now.getTime() - date.getTime()) / (1000 * 60 * 60 * 24));

    if (diffDays === 0) return 'Today';
    if (diffDays === 1) return 'Yesterday';
    if (diffDays < 7) return `${diffDays} days ago`;
    return date.toLocaleDateString();
  };

  const formatDuration = (seconds: number) => {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    if (hours > 0) {
      return `${hours}h ${minutes}m`;
    }
    return `${minutes}m`;
  };

  const getRouteIcon = (type: string) => {
    switch (type) {
      case 'bike':
        return '🚴';
      case 'walk':
        return '🚶';
      case 'run':
        return '🏃';
      default:
        return '🚴';
    }
  };

  const getRouteColor = (type: string): string[] => {
    switch (type) {
      case 'bike':
        return [colors.brandPurple, colors.brandViolet];
      case 'walk':
        return ['#34d399', '#10b981'];
      case 'run':
        return ['#fb923c', '#f97316'];
      default:
        return [colors.brandPurple, colors.brandViolet];
    }
  };

  const isInitialLoading = historyLoading && rides.length === 0;

  const renderRideItem = useCallback(({ item }: { item: HistoryRide }) => (
    <Card style={styles.rideCard}>
      <View style={styles.rideHeader}>
        <View style={styles.rideHeaderLeft}>
          <View style={[styles.routeIconContainer, { backgroundColor: getRouteColor(item.routeType)[0] + '20' }]}>
            <Text style={styles.routeIcon}>{getRouteIcon(item.routeType)}</Text>
          </View>
          <View>
            <Text style={styles.rideType}>{item.routeType.charAt(0).toUpperCase() + item.routeType.slice(1)} Ride</Text>
            <Text style={styles.rideDate}>{formatDate(new Date(item.startedAt).toISOString())}</Text>
            <Text style={styles.rideDate}>{HISTORY_STATUS_LABELS[item.status]}</Text>
          </View>
        </View>
        <View style={styles.rideRewards}>
          <Text style={styles.xpText}>+{formatXP(item.xpEarned)} XP</Text>
          <Text style={styles.rewardSeparator}>•</Text>
          <Text style={styles.imeraText}>+{formatImeraTokens(item.imeraEarned)} iMERA</Text>
        </View>
      </View>

      <View style={styles.statsGrid}>
        <View style={styles.statItem}>
          <Text style={styles.statLabel}>Distance</Text>
          <Text style={styles.statValue}>{formatDistanceKm(item.distance)} km</Text>
        </View>
        <View style={styles.statItem}>
          <Text style={styles.statLabel}>Duration</Text>
          <Text style={styles.statValue}>{formatDuration(item.duration)}</Text>
        </View>
        <View style={styles.statItem}>
          <Text style={styles.statLabel}>Avg Speed</Text>
          <Text style={styles.statValue}>{item.avgSpeed.toFixed(1)} km/h</Text>
        </View>
        <View style={styles.statItem}>
          <Text style={styles.statLabel}>Max Speed</Text>
          <Text style={styles.statValue}>{item.maxSpeed === null ? '—' : `${item.maxSpeed.toFixed(1)} km/h`}</Text>
        </View>
      </View>
    </Card>
  ), [getRouteColor, getRouteIcon, formatDate, formatDuration]);

  const listHeader = useMemo(() => (
    <View style={styles.listHeader}>
      <SectionHeader title="Ride History" subtitle="Track your progress and achievements" />
      <GuestBanner compact message="Sign in to view your account history. Private rides stay on the device where you recorded them." />
      <VerifiedRidesPanel refreshKey={evidenceRefresh} />
      {(historyError || earningsError) && (
        <Text style={styles.historyNotice} accessibilityRole="alert">
          Some history or earnings could not load. Saved rides remain visible. Pull down to retry.
        </Text>
      )}

      <View style={styles.summaryContainer}>
        <Card style={styles.summaryCard}>
          <LinearGradient
            colors={[colors.brandPurple + '1A', colors.brandViolet + '1A']}
            style={styles.summaryGradient}
          >
            <Text style={styles.summaryLabel} numberOfLines={1}>Distance</Text>
            <Text style={styles.summaryValue} numberOfLines={1} adjustsFontSizeToFit>
              {formatDistanceKm(distance)}
            </Text>
            <Text style={styles.summaryUnit}>km</Text>
          </LinearGradient>
        </Card>
        <Card style={styles.summaryCard}>
          <LinearGradient
            colors={['#34d3991A', '#10b9811A']}
            style={styles.summaryGradient}
          >
            <Text style={styles.summaryLabel} numberOfLines={1}>XP</Text>
            <Text style={styles.summaryValue} numberOfLines={1} adjustsFontSizeToFit>
              {earnings ? formatXP(earnings.xp) : '—'}
            </Text>
            <Text style={styles.summaryUnit}>XP</Text>
          </LinearGradient>
        </Card>
        <Card style={styles.summaryCard}>
          <LinearGradient
            colors={['#fbbf241A', '#f59e0b1A']}
            style={styles.summaryGradient}
          >
            <Text style={styles.summaryLabel} numberOfLines={1}>iMERA</Text>
            <Text style={styles.summaryValue} numberOfLines={1} adjustsFontSizeToFit>
              {earnings ? formatImeraTokens(earnings.imera) : '—'}
            </Text>
            <Text style={styles.summaryUnit}>iMERA</Text>
          </LinearGradient>
        </Card>
      </View>

      <View style={styles.filtersContainer}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filterScroll}>
          <View style={styles.filterRow}>
            {(['all', 'bike', 'walk', 'run'] as const).map((f) => (
              <Pressable
                key={f}
                onPress={() => setFilter(f)}
                style={[
                  styles.filterButton,
                  filter === f && styles.filterButtonActive
                ]}
              >
                {filter === f ? (
                  <LinearGradient
                    colors={[colors.brandPurple, colors.brandBlue300]}
                    style={styles.filterGradient}
                  >
                    <Text style={styles.filterButtonTextActive}>
                      {f.charAt(0).toUpperCase() + f.slice(1)}
                    </Text>
                  </LinearGradient>
                ) : (
                  <Text style={styles.filterButtonText}>
                    {f.charAt(0).toUpperCase() + f.slice(1)}
                  </Text>
                )}
              </Pressable>
            ))}
          </View>
        </ScrollView>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.filterScroll}>
          <View style={styles.filterRow}>
            {(['week', 'month', 'year'] as const).map((t) => (
              <Pressable
                key={t}
                onPress={() => setTimeFilter(t)}
                style={[
                  styles.filterButton,
                  styles.timeFilterButton,
                  timeFilter === t && styles.timeFilterButtonActive
                ]}
              >
                <Text style={[
                  styles.filterButtonText,
                  timeFilter === t && styles.timeFilterButtonTextActive
                ]}>
                  {t.charAt(0).toUpperCase() + t.slice(1)}
                </Text>
              </Pressable>
            ))}
          </View>
        </ScrollView>
      </View>
    </View>
  ), [distance, earnings, filter, timeFilter, evidenceRefresh, historyError, earningsError]);

  const listFooter = useMemo(
    () => (
      <View style={styles.listFooter}>
        {historyLoading && rides.length > 0 ? (
          <LoadingBlock message="Loading more…" color={colors.brandPurple} />
        ) : hasMore ? (
          <Pressable
            style={({ pressed }) => [styles.loadMoreButton, pressed && { opacity: 0.9 }]}
            onPress={handleLoadMore}
            accessibilityLabel="Load more rides"
            accessibilityRole="button"
          >
            <Text style={styles.loadMoreText}>Load more rides</Text>
          </Pressable>
        ) : (
          <View style={styles.footerSpacer} />
        )}
      </View>
    ),
    [historyLoading, rides.length, hasMore, handleLoadMore]
  );

  return (
    <Screen scroll={false} animate={false} contentStyle={{ flex: 1, paddingHorizontal: 0, paddingTop: 0 }}>
      <FlatList
        data={rides}
        keyExtractor={(item) => item.key}
        renderItem={renderRideItem}
        ListHeaderComponent={listHeader}
        ListFooterComponent={listFooter}
        ListEmptyComponent={
          isInitialLoading ? (
            <ListSkeleton rows={4} />
          ) : (
            <View style={styles.emptyContainer}>
              <Ionicons name="bicycle-outline" size={48} color={colors.textTertiary} style={styles.emptyIcon} />
              <Text style={styles.emptyText}>{historyError ? 'History unavailable' : 'No rides yet'}</Text>
              <Text style={styles.emptySubtext}>
                {historyError ? 'Could not load all your history. Pull down to retry.' : isGuest ? 'Sign in from More to record rides and view your account history.' : 'Completed account rides and rides saved on this device appear here.'}
              </Text>
              <PressableScale
                style={styles.emptyCtaButton}
                scaleTo={0.96}
                onPress={() => navigation.navigate(isGuest ? 'MoreHome' : 'Track')}
                accessibilityLabel={isGuest ? 'Sign in' : 'Record a ride'}
                accessibilityRole="button"
              >
                <Text style={styles.emptyCtaText}>{isGuest ? 'Sign in' : 'Record a ride'}</Text>
              </PressableScale>
            </View>
          )
        }
        contentContainerStyle={styles.listContent}
        refreshing={refreshing}
        onRefresh={onRefresh}
        onEndReached={hasMore ? handleLoadMore : undefined}
        onEndReachedThreshold={0.5}
        initialNumToRender={HISTORY_PAGE_SIZE}
        maxToRenderPerBatch={8}
        windowSize={7}
        updateCellsBatchingPeriod={50}
        removeClippedSubviews
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  historyNotice: { color: colors.textSecondary, marginVertical: 12, lineHeight: 20 },
  listHeader: {
    paddingTop: 8,
  },
  listContent: {
    paddingHorizontal: 16,
    paddingBottom: 40,
  },
  listFooter: {
    paddingHorizontal: 16,
    paddingBottom: 24,
  },
  summaryContainer: {
    flexDirection: 'row',
    gap: 12,
    marginBottom: 20,
  },
  summaryCard: {
    flex: 1,
    padding: 0,
    overflow: 'hidden',
  },
  summaryGradient: {
    padding: 16,
    borderRadius: 16,
  },
  summaryLabel: {
    color: colors.textSecondary,
    fontSize: 11,
    fontWeight: '600',
    marginBottom: 4,
  },
  summaryValue: {
    color: colors.textPrimary,
    fontSize: 18,
    fontWeight: '800',
  },
  summaryUnit: {
    marginTop: 2,
    fontSize: 12,
    color: colors.textTertiary,
    fontWeight: '600',
  },
  filtersContainer: {
    marginBottom: 20,
    gap: 12,
  },
  filterScroll: {
    marginHorizontal: -4,
  },
  filterRow: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 4,
  },
  filterButton: {
    borderRadius: 12,
    overflow: 'hidden',
    minWidth: 60,
  },
  filterButtonActive: {
    // Handled by gradient
  },
  filterGradient: {
    paddingHorizontal: 16,
    paddingVertical: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  filterButtonText: {
    color: colors.textSecondary,
    fontSize: 14,
    fontWeight: '600',
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  filterButtonTextActive: {
    color: '#fff',
    fontSize: 14,
    fontWeight: '600',
  },
  timeFilterButton: {
    backgroundColor: colors.surface2,
  },
  timeFilterButtonActive: {
    backgroundColor: colors.surfaceCard,
    borderWidth: 1,
    borderColor: colors.brandPurple + '80',
  },
  timeFilterButtonTextActive: {
    color: colors.textPrimary,
  },
  loadMoreButton: {
    alignSelf: 'center',
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border1,
    backgroundColor: colors.surfaceCard,
  },
  loadMoreText: {
    color: colors.textPrimary,
    fontSize: 13,
    fontWeight: '700',
  },
  footerSpacer: {
    height: 20,
  },
  loadingContainer: {
    padding: 40,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadingText: {
    color: colors.textSecondary,
    marginTop: 12,
    fontSize: 14,
  },
  emptyContainer: {
    padding: 40,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface2,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border1,
  },
  emptyText: {
    color: colors.textSecondary,
    fontSize: 16,
    fontWeight: '600',
    marginBottom: 4,
  },
  emptySubtext: {
    color: colors.textTertiary,
    fontSize: 14,
    marginBottom: 8,
  },
  emptyIcon: {
    marginBottom: 12,
  },
  emptyCtaButton: {
    marginTop: 8,
    paddingVertical: 12,
    paddingHorizontal: 24,
    borderRadius: 12,
    backgroundColor: colors.brandPurple,
  },
  emptyCtaText: {
    fontSize: 16,
    fontWeight: '700',
    color: '#fff',
  },
  rideCard: {
    marginBottom: 16,
    padding: 16,
  },
  rideHeader: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: 16,
  },
  rideHeaderLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    flex: 1,
    minWidth: 180,
  },
  routeIconContainer: {
    width: 48,
    height: 48,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
  },
  routeIcon: {
    fontSize: 24,
  },
  rideType: {
    color: colors.textPrimary,
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 2,
  },
  rideDate: {
    color: colors.textTertiary,
    fontSize: 12,
  },
  rideRewards: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  xpText: {
    color: '#fbbf24',
    fontSize: 12,
    fontWeight: '600',
  },
  rewardSeparator: {
    color: colors.textTertiary,
    fontSize: 12,
  },
  imeraText: {
    color: '#34d399',
    fontSize: 12,
    fontWeight: '600',
  },
  statsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
  },
  statItem: {
    flex: 1,
    minWidth: '45%',
    backgroundColor: colors.surface2,
    borderRadius: 12,
    padding: 12,
  },
  statLabel: {
    color: colors.textTertiary,
    fontSize: 11,
    fontWeight: '600',
    marginBottom: 4,
  },
  statValue: {
    color: colors.textPrimary,
    fontSize: 16,
    fontWeight: '700',
  },
});
