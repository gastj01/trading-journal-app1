import { useEffect, useRef, useState } from 'react'
import { View, Text, ScrollView, RefreshControl, StyleSheet } from 'react-native'
import { useRouter } from 'expo-router'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Feather } from '@expo/vector-icons'
import { supabase } from '../../src/lib/supabase'
import { tapDiag } from '../../src/lib/tapDiag'
import { calcWeightedR } from '../../src/lib/tradeCalc'
import type { Trade, TradingAccount, ManagementEvent } from '../../src/types'

export default function DashboardScreen() {
  const router = useRouter()
  const [trades, setTrades] = useState<Trade[]>([])
  const [account, setAccount] = useState<TradingAccount | null>(null)
  const [managementEvents, setManagementEvents] = useState<ManagementEvent[]>([])
  const [refreshing, setRefreshing] = useState(false)
  const [addBtnPressed, setAddBtnPressed] = useState(false)
  const addBtnRef = useRef<View>(null)

  function measureAddBtn() {
    addBtnRef.current?.measureInWindow((x, y, width, height) => {
      tapDiag.plusButtonRect = { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }
    })
  }

  // Best-effort: pull in any new/closed manual Propr trades before loading
  // the trade list, so the home tab doesn't wait up to 10 minutes for the
  // next cron tick. Never blocks the screen on failure (offline, function
  // cold start, etc.) - the cron job still covers it either way.
  async function triggerPropSync() {
    try {
      await supabase.functions.invoke('mmt-propr-manual-sync', { body: {} })
    } catch {
      // ignored - cron job covers this regardless
    }
  }

  async function load() {
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return

    await triggerPropSync()

    const [{ data: accs }, { data: trd }, { data: evData }] = await Promise.all([
      supabase.from('trading_accounts').select('*').eq('user_id', user.id).eq('is_default', true).single(),
      supabase.from('trades').select('*').eq('user_id', user.id).order('opened_at', { ascending: false }).limit(100),
      supabase.from('trade_management_events').select('*').eq('user_id', user.id),
    ])

    setAccount(accs)
    setTrades(trd ?? [])
    setManagementEvents(evData ?? [])
  }

  useEffect(() => { load() }, [])

  async function onRefresh() {
    setRefreshing(true)
    await load()
    setRefreshing(false)
  }

  const eventsByTradeId = new Map<string, ManagementEvent[]>()
  for (const ev of managementEvents) {
    if (!eventsByTradeId.has(ev.trade_id)) eventsByTradeId.set(ev.trade_id, [])
    eventsByTradeId.get(ev.trade_id)!.push(ev)
  }

  const closed = trades.filter(t => t.status === 'closed')
  const open = trades.filter(t => t.status === 'open')
  // Same weighted-R math as Analytics (accounts for partial closes/BE moves
  // via trade_management_events) so the two tabs agree on the same trades -
  // a raw entry-vs-exit comparison ignored partials entirely.
  const rValues = closed.map(t => t.exit_price != null ? calcWeightedR(t, eventsByTradeId.get(t.id) ?? []) ?? 0 : 0)
  const wins = closed.filter((_, i) => rValues[i] > 0)
  const winRate = closed.length > 0 ? (wins.length / closed.length) * 100 : 0
  const totalR = rValues.reduce((a, b) => a + b, 0)

  const needsReflection = trades.filter(t => t.status === 'closed' && t.needs_reflection)
  const recent = trades.filter(t => t.status === 'closed').slice(0, 5)

  return (
    <SafeAreaView style={s.safe}>
      <ScrollView
        style={s.scroll}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor="#22c55e" />}
      >
        {/* Header */}
        <View style={s.header}>
          <View>
            <Text style={s.accountName}>{account?.name ?? 'Trading Journal'}</Text>
            <Text style={s.subtitle}>{account?.platform ?? ''}</Text>
          </View>
          {/* Split-screen touch bug workaround: this button no longer uses
              TouchableOpacity. Diagnosed (2026-08-18) with matched full-
              screen vs. split taps on the same build: the classic responder
              path (onStartShouldSetResponderCapture/onTouchStart on a plain
              View, kept below as an observer) fires identically in both
              modes, but TouchableOpacity's Pressability-based onPress only
              fires full-screen - in split it silently never resolves the
              press, even though native dispatch is clean and the touch
              lands inside the button's bounds. Fix: claim the responder
              directly on a plain View and act on onResponderRelease, which
              bypasses Pressability entirely. onResponderTerminationRequest
              returns false so the parent ScrollView can't steal the
              gesture mid-press. Visual press feedback is manual (opacity)
              since TouchableOpacity isn't in the tree anymore. */}
          <View
            onStartShouldSetResponderCapture={() => {
              tapDiag.plusResponderCaptureCount++
              tapDiag.lastPlusResponderCaptureAt = Date.now()
              measureAddBtn()
              return false
            }}
            onTouchStart={() => {
              tapDiag.plusTouchStartCount++
              tapDiag.lastPlusTouchStartAt = Date.now()
              measureAddBtn()
            }}
          >
            <View
              ref={addBtnRef}
              onLayout={measureAddBtn}
              style={[s.addBtn, addBtnPressed && s.addBtnPressed]}
              onStartShouldSetResponder={() => true}
              onResponderTerminationRequest={() => false}
              onResponderGrant={() => setAddBtnPressed(true)}
              onResponderRelease={() => {
                setAddBtnPressed(false)
                tapDiag.plusPressCount++
                tapDiag.lastPlusPressAt = Date.now()
                router.push('/trade/new')
              }}
              onResponderTerminate={() => setAddBtnPressed(false)}
            >
              <Feather name="plus" size={20} color="#000" />
            </View>
          </View>
        </View>

        {/* Stats Grid */}
        <View style={s.statsGrid}>
          <StatCard label="Trades" value={String(closed.length)} sub={`${open.length} offen`} />
          <StatCard label="Win Rate" value={`${winRate.toFixed(1)}%`} sub={`${wins.length}W / ${closed.length - wins.length}L`} positive={winRate >= 50} />
          <StatCard label="Total R" value={totalR.toFixed(2) + 'R'} positive={totalR > 0} />
          <StatCard label="Konto" value={`$${account?.initial_balance?.toLocaleString() ?? '—'}`} sub={account?.currency ?? ''} />
        </View>

        {/* Open Trades */}
        {open.length > 0 && (
          <View style={s.section}>
            <View style={s.sectionHeader}>
              <Feather name="activity" size={16} color="#f59e0b" />
              <Text style={s.sectionTitle}>Offene Positionen</Text>
            </View>
            {open.map(t => <TradeRow key={t.id} trade={t} events={eventsByTradeId.get(t.id) ?? []} onPress={() => router.push(`/trade/${t.id}`)} />)}
          </View>
        )}

        {/* Needs Reflection */}
        {needsReflection.length > 0 && (
          <View style={s.section}>
            <View style={s.sectionHeader}>
              <Feather name="message-circle" size={16} color="#60a5fa" />
              <Text style={s.sectionTitle}>Nachbesprechung fehlt</Text>
            </View>
            {needsReflection.map(t => <TradeRow key={t.id} trade={t} events={eventsByTradeId.get(t.id) ?? []} onPress={() => router.push(`/trade/${t.id}`)} />)}
          </View>
        )}

        {/* Recent Trades */}
        <View style={s.section}>
          <Text style={s.sectionTitle}>Letzte Trades</Text>
          {recent.map(t => (
            <TradeRow key={t.id} trade={t} events={eventsByTradeId.get(t.id) ?? []} onPress={() => router.push(`/trade/${t.id}`)} />
          ))}
        </View>
      </ScrollView>
    </SafeAreaView>
  )
}

function StatCard({ label, value, sub, positive }: { label: string; value: string; sub?: string; positive?: boolean }) {
  return (
    <View style={s.card}>
      <Text style={s.cardLabel}>{label}</Text>
      <Text style={[s.cardValue, positive === true && s.green, positive === false && s.red]}>{value}</Text>
      {sub && <Text style={s.cardSub}>{sub}</Text>}
    </View>
  )
}

function TradeRow({ trade, events, onPress }: { trade: Trade; events: ManagementEvent[]; onPress: () => void }) {
  const isLong = trade.side === 'long'
  // Win/loss from the weighted R (partial closes count), same as the Journal and
  // trade detail. Falls back to the plain exit-vs-entry check only if R can't be computed.
  const weightedR = trade.exit_price != null ? calcWeightedR(trade, events) : null
  const isWin = weightedR != null
    ? weightedR > 0
    : trade.exit_price != null && (
        isLong ? trade.exit_price > trade.entry_price : trade.exit_price < trade.entry_price
      )
  const date = new Date(trade.opened_at).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit' })
  const [pressed, setPressed] = useState(false)

  // Split-screen touch bug workaround — same pattern as the "+" button above
  // and the Journal TradeItem row, both proven fixes (see app/(tabs)/journal.tsx).
  return (
    <View
      style={[s.tradeRow, pressed && s.tradeRowPressed]}
      onStartShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={() => setPressed(true)}
      onResponderRelease={() => {
        setPressed(false)
        onPress()
      }}
      onResponderTerminate={() => setPressed(false)}
    >
      <View style={[s.sideBadge, isLong ? s.longBg : s.shortBg]}>
        {isLong ? <Feather name="trending-up" size={14} color="#22c55e" /> : <Feather name="trending-down" size={14} color="#ef4444" />}
      </View>
      <View style={s.tradeInfo}>
        <Text style={s.tradeSymbol}>{trade.symbol}</Text>
        <Text style={s.tradeMeta}>{date} · {trade.timeframe} · {trade.risk_percent}%R</Text>
      </View>
      <View style={s.tradeRight}>
        <Text style={s.tradePrice}>{trade.entry_price.toLocaleString()}</Text>
        {trade.status === 'open'
          ? <Text style={s.openBadge}>OFFEN</Text>
          : <Text style={[s.result, isWin ? s.green : s.red]}>{isWin ? 'WIN' : 'LOSS'}</Text>
        }
      </View>
    </View>
  )
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#0f0f0f' },
  scroll: { flex: 1 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 20, paddingTop: 12 },
  accountName: { color: '#fff', fontSize: 20, fontWeight: '700' },
  subtitle: { color: '#666', fontSize: 13, marginTop: 2 },
  addBtn: { backgroundColor: '#22c55e', borderRadius: 20, padding: 8 },
  addBtnPressed: { opacity: 0.6 },
  statsGrid: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 12, gap: 8, marginBottom: 8 },
  card: { backgroundColor: '#1a1a1a', borderRadius: 12, padding: 14, width: '48%', flex: 1, minWidth: '45%' },
  cardLabel: { color: '#888', fontSize: 12, marginBottom: 4 },
  cardValue: { color: '#fff', fontSize: 22, fontWeight: '700' },
  cardSub: { color: '#666', fontSize: 11, marginTop: 2 },
  section: { paddingHorizontal: 16, marginTop: 16, marginBottom: 8 },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 10 },
  sectionTitle: { color: '#aaa', fontSize: 13, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 10 },
  tradeRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#1a1a1a', borderRadius: 10, padding: 12, marginBottom: 8 },
  tradeRowPressed: { opacity: 0.6 },
  sideBadge: { width: 32, height: 32, borderRadius: 8, alignItems: 'center', justifyContent: 'center', marginRight: 12 },
  longBg: { backgroundColor: '#052e16' },
  shortBg: { backgroundColor: '#2d0a0a' },
  tradeInfo: { flex: 1 },
  tradeSymbol: { color: '#fff', fontSize: 15, fontWeight: '600' },
  tradeMeta: { color: '#666', fontSize: 12, marginTop: 2 },
  tradeRight: { alignItems: 'flex-end' },
  tradePrice: { color: '#aaa', fontSize: 13 },
  result: { fontSize: 12, fontWeight: '700', marginTop: 2 },
  openBadge: { color: '#f59e0b', fontSize: 12, fontWeight: '700', marginTop: 2 },
  green: { color: '#22c55e' },
  red: { color: '#ef4444' },
})
