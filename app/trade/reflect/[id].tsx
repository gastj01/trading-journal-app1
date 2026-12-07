import { useEffect, useRef, useState } from 'react'
import { View, Text, TextInput, ScrollView, StyleSheet, ActivityIndicator, Alert, KeyboardAvoidingView, Platform, Switch } from 'react-native'
import { PressFix } from '../../../src/components/PressFix'
import { SafeAreaView } from 'react-native-safe-area-context'
import { useLocalSearchParams, useRouter } from 'expo-router'
import { Feather } from '@expo/vector-icons'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { supabase } from '../../../src/lib/supabase'
import { startReflection, sendReflectionTurn, SEED_USER_MESSAGE } from '../../../src/lib/reflection'
import type { ReflectionResult } from '../../../src/lib/reflection'
import { ANTHROPIC_KEY } from '../../(tabs)/settings'
import type { Trade, TagDefinition, ManagementEvent, ReflectionMessage, TradeReflection } from '../../../src/types'

type Phase = 'loading' | 'chat' | 'review' | 'saving' | 'done' | 'error'

export default function TradeReflectScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const router = useRouter()
  const scrollRef = useRef<ScrollView>(null)
  const [trade, setTrade] = useState<Trade | null>(null)
  const [tags, setTags] = useState<TagDefinition[]>([])
  const [allTagDefs, setAllTagDefs] = useState<TagDefinition[]>([])
  const [events, setEvents] = useState<ManagementEvent[]>([])
  const [existingReflection, setExistingReflection] = useState<TradeReflection | null>(null)

  const [phase, setPhase] = useState<Phase>('loading')
  const [thinking, setThinking] = useState(false)
  const [messages, setMessages] = useState<ReflectionMessage[]>([])
  const [input, setInput] = useState('')
  const [error, setError] = useState<string | null>(null)

  const [result, setResult] = useState<ReflectionResult | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    async function load() {
      const [{ data: t }, { data: tagAssign }, { data: evData }, { data: refl }] = await Promise.all([
        supabase.from('trades').select('*').eq('id', id).single(),
        supabase.from('trade_tag_assignments').select('*, tag:trade_tag_definitions(*)').eq('trade_id', id),
        supabase.from('trade_management_events').select('*').eq('trade_id', id).order('event_time', { ascending: true }),
        supabase.from('trade_reflections').select('*').eq('trade_id', id).maybeSingle(),
      ])
      if (!t) { setError('Trade nicht gefunden.'); setPhase('error'); return }
      setTrade(t)
      setTags((tagAssign ?? []).map((a: any) => a.tag).filter(Boolean))
      setEvents(evData ?? [])

      const { data: { user } } = await supabase.auth.getUser()
      if (user) {
        const { data: tdefs } = await supabase.from('trade_tag_definitions').select('*').eq('user_id', user.id)
        setAllTagDefs(tdefs ?? [])
      }

      if (refl) {
        // Already reflected once — show the saved result directly, editable,
        // rather than re-running the (paid) dialogue again by default.
        setExistingReflection(refl)
        setResult({
          summary: refl.summary ?? '',
          deviatedFromPlan: !!refl.deviated_from_plan,
          tags: [],
        })
        setPhase('review')
        return
      }

      const key = await AsyncStorage.getItem(ANTHROPIC_KEY)
      if (!key) {
        setError('Kein Anthropic API Key gesetzt. Bitte in Einstellungen → KI-Analyse eintragen.')
        setPhase('error')
        return
      }

      setPhase('chat')
      setThinking(true)
      try {
        const question = await startReflection(key, t, (tagAssign ?? []).map((a: any) => a.tag).filter(Boolean), evData ?? [])
        // Anthropic's API requires the first message in the array to have
        // role "user" — keep the seed turn in state (so later history sent
        // back to the API stays validly alternating user/assistant/...)
        // but it's filtered out of the rendered bubble list below, since
        // it's not something the trader actually said.
        setMessages([SEED_USER_MESSAGE, { role: 'assistant', content: question }])
      } catch (e: any) {
        setError(e?.message ?? 'Fehler beim Starten der Nachbesprechung.')
        setPhase('error')
      } finally {
        setThinking(false)
      }
    }
    if (id) load()
  }, [id])

  async function sendAnswer() {
    const trimmed = input.trim()
    if (!trimmed || !trade || thinking) return
    const key = await AsyncStorage.getItem(ANTHROPIC_KEY)
    if (!key) { setError('Kein Anthropic API Key gesetzt.'); setPhase('error'); return }

    const nextMessages: ReflectionMessage[] = [...messages, { role: 'user', content: trimmed }]
    setMessages(nextMessages)
    setInput('')
    setThinking(true)
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 100)

    try {
      const turn = await sendReflectionTurn(key, trade, tags, events, nextMessages)
      if ('result' in turn) {
        setResult(turn.result)
        setPhase('review')
      } else {
        setMessages([...nextMessages, { role: 'assistant', content: turn.question }])
        setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 100)
      }
    } catch (e: any) {
      setError(e?.message ?? 'Fehler bei der Antwort.')
      setPhase('error')
    } finally {
      setThinking(false)
    }
  }

  async function handleSave() {
    if (!trade || !result || saving) return
    setSaving(true)

    const { data: { user } } = await supabase.auth.getUser()
    if (!user) { setSaving(false); return }

    const { error: reflError } = await supabase.from('trade_reflections').upsert({
      trade_id: trade.id,
      user_id: user.id,
      summary: result.summary,
      deviated_from_plan: result.deviatedFromPlan,
      raw_transcript: messages.length > 0 ? messages : existingReflection?.raw_transcript ?? null,
    }, { onConflict: 'trade_id' })

    if (reflError) {
      setSaving(false)
      Alert.alert('Fehler', reflError.message)
      return
    }

    // Create + assign suggested tags — reuses the exact additive pattern
    // trade/[id].tsx's runKiReview already uses for the one-shot KI
    // review, so tag assignment behaves identically everywhere in the app.
    if (result.tags.length > 0) {
      const existingNames = new Set(allTagDefs.map(t => t.name.toLowerCase()))
      const toCreate = result.tags.filter(t => !existingNames.has(t.name.toLowerCase()))
      let createdDefs: TagDefinition[] = []
      if (toCreate.length) {
        const { data: created } = await supabase.from('trade_tag_definitions')
          .insert(toCreate.map(t => ({ user_id: user.id, name: t.name, tag_type: t.type })))
          .select()
        if (created) createdDefs = created
      }
      const byName = new Map([...allTagDefs, ...createdDefs].map(td => [td.name.toLowerCase(), td]))
      const alreadyAssigned = new Set(tags.map(t => t.id))
      const toAssign = result.tags
        .map(t => byName.get(t.name.toLowerCase()))
        .filter((td): td is TagDefinition => !!td && !alreadyAssigned.has(td.id))
      if (toAssign.length) {
        await supabase.from('trade_tag_assignments').insert(
          toAssign.map(td => ({ trade_id: trade.id, tag_id: td.id, user_id: user.id })),
        )
      }
    }

    await supabase.from('trades').update({ needs_reflection: false }).eq('id', trade.id)

    setSaving(false)
    setPhase('done')
  }

  return (
    <SafeAreaView style={s.safe}>
      <View style={s.header}>
        <PressFix onPress={() => router.back()} style={s.closeBtn}>
          <Feather name="x" size={20} color="#aaa" />
        </PressFix>
        <Text style={s.title}>Nachbesprechung</Text>
        <View style={{ width: 36 }} />
      </View>

      {trade && (
        <View style={s.tradeCard}>
          <Text style={s.tradeSymbol}>{trade.symbol} <Text style={trade.side === 'long' ? s.green : s.red}>{trade.side.toUpperCase()}</Text></Text>
          <Text style={s.tradeMeta}>{trade.timeframe ?? '—'} · Entry {trade.entry_price} · Exit {trade.exit_price ?? '—'}</Text>
        </View>
      )}

      {phase === 'loading' && (
        <View style={s.loadingBox}>
          <ActivityIndicator size="large" color="#818cf8" />
        </View>
      )}

      {phase === 'error' && (
        <View style={s.errorBox}>
          <Text style={s.errorText}>{error}</Text>
          <PressFix onPress={() => router.back()} style={s.retryBtn}>
            <Text style={s.retryText}>Zurück</Text>
          </PressFix>
        </View>
      )}

      {phase === 'chat' && (
        <>
          <ScrollView ref={scrollRef} style={s.scroll} contentContainerStyle={s.chatContent}>
            {messages.slice(1).map((m, i) => (
              <View key={i} style={m.role === 'assistant' ? s.aiBubble : s.userBubble}>
                {m.role === 'assistant' && <Feather name="cpu" size={14} color="#818cf8" style={s.aiIcon} />}
                <Text style={m.role === 'assistant' ? s.aiText : s.userText}>{m.content}</Text>
              </View>
            ))}
            {thinking && (
              <View style={s.aiBubble}>
                <ActivityIndicator size="small" color="#818cf8" />
              </View>
            )}
          </ScrollView>
          <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
            <View style={s.inputRow}>
              <TextInput
                style={s.chatInput}
                placeholderTextColor="#444"
                placeholder="Antwort eingeben..."
                value={input}
                onChangeText={setInput}
                multiline
                returnKeyType="send"
                onSubmitEditing={sendAnswer}
                editable={!thinking}
              />
              <PressFix onPress={sendAnswer} style={s.sendBtn} disabled={!input.trim() || thinking}>
                <Feather name="send" size={18} color={input.trim() && !thinking ? '#818cf8' : '#333'} />
              </PressFix>
            </View>
          </KeyboardAvoidingView>
        </>
      )}

      {(phase === 'review' || phase === 'saving') && result && (
        <ScrollView style={s.scroll} contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
          <Text style={s.label}>Zusammenfassung</Text>
          <TextInput
            style={[s.input, s.summaryInput]}
            value={result.summary}
            onChangeText={text => setResult(r => r ? { ...r, summary: text } : r)}
            multiline
            textAlignVertical="top"
            placeholderTextColor="#555"
          />

          <View style={s.deviationRow}>
            <Text style={s.deviationLabel}>Vom Plan abgewichen</Text>
            <Switch
              value={result.deviatedFromPlan}
              onValueChange={v => setResult(r => r ? { ...r, deviatedFromPlan: v } : r)}
              trackColor={{ false: '#2a2a2a', true: '#818cf8' }}
            />
          </View>

          {result.tags.length > 0 && (
            <>
              <Text style={s.label}>Vorgeschlagene Tags</Text>
              <View style={s.tagList}>
                {result.tags.map((t, i) => (
                  <View key={i} style={[s.tag, t.type === 'mistake' ? s.tagMistake : t.type === 'execution' ? s.tagExecution : s.tagContext]}>
                    <Text style={s.tagText}>{t.name.replace(/_/g, ' ')}</Text>
                  </View>
                ))}
              </View>
            </>
          )}

          <PressFix style={s.saveBtn} onPress={handleSave} disabled={saving}>
            {saving ? <ActivityIndicator size="small" color="#000" /> : <Feather name="check" size={16} color="#000" />}
            <Text style={s.saveBtnText}>{saving ? 'Speichert...' : 'Speichern'}</Text>
          </PressFix>
        </ScrollView>
      )}

      {phase === 'done' && (
        <View style={s.loadingBox}>
          <Feather name="check-circle" size={40} color="#22c55e" />
          <Text style={s.doneText}>Nachbesprechung gespeichert.</Text>
          <PressFix onPress={() => router.back()} style={s.retryBtn}>
            <Text style={[s.retryText, { color: '#818cf8' }]}>Zurück zum Trade</Text>
          </PressFix>
        </View>
      )}
    </SafeAreaView>
  )
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#0f0f0f' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 16, paddingBottom: 8 },
  closeBtn: { padding: 8 },
  title: { color: '#fff', fontSize: 16, fontWeight: '700' },
  tradeCard: { backgroundColor: '#1a1a1a', borderRadius: 12, padding: 14, marginHorizontal: 16, marginBottom: 12 },
  tradeSymbol: { color: '#fff', fontSize: 16, fontWeight: '700', marginBottom: 2 },
  tradeMeta: { color: '#666', fontSize: 13 },
  green: { color: '#22c55e' },
  red: { color: '#ef4444' },
  loadingBox: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 40 },
  doneText: { color: '#aaa', fontSize: 14 },
  errorBox: { backgroundColor: '#2d0a0a', borderRadius: 10, padding: 14, margin: 16 },
  errorText: { color: '#ef4444', fontSize: 13, marginBottom: 10 },
  retryBtn: { alignSelf: 'flex-start' },
  retryText: { color: '#ef4444', fontSize: 13, fontWeight: '600' },
  scroll: { flex: 1 },
  chatContent: { padding: 16, paddingBottom: 20, gap: 12 },
  aiBubble: { flexDirection: 'row', alignItems: 'flex-start', gap: 8, backgroundColor: '#1a1a2d', borderRadius: 12, borderBottomLeftRadius: 4, padding: 12, alignSelf: 'flex-start', maxWidth: '85%' },
  userBubble: { backgroundColor: '#1a1a1a', borderRadius: 12, borderBottomRightRadius: 4, padding: 12, alignSelf: 'flex-end', maxWidth: '85%' },
  aiIcon: { marginTop: 2 },
  aiText: { color: '#c7d2fe', fontSize: 14, lineHeight: 20, flex: 1 },
  userText: { color: '#fff', fontSize: 14, lineHeight: 20 },
  inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8, padding: 12, borderTopWidth: 1, borderTopColor: '#1a1a1a' },
  chatInput: { flex: 1, backgroundColor: '#1a1a1a', borderRadius: 12, padding: 12, color: '#fff', fontSize: 14, maxHeight: 100, borderWidth: 1, borderColor: '#2a2a2a' },
  sendBtn: { padding: 12, backgroundColor: '#1a1a2d', borderRadius: 12, borderWidth: 1, borderColor: '#818cf833' },
  content: { padding: 16, paddingBottom: 40 },
  label: { color: '#888', fontSize: 12, fontWeight: '600', marginBottom: 6, marginTop: 14 },
  input: { backgroundColor: '#1a1a1a', borderRadius: 10, padding: 12, color: '#fff', fontSize: 14, borderWidth: 1, borderColor: '#2a2a2a' },
  summaryInput: { minHeight: 140, lineHeight: 20 },
  deviationRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#1a1a1a', borderRadius: 10, padding: 12, marginTop: 14 },
  deviationLabel: { color: '#ccc', fontSize: 14 },
  tagList: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  tag: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6 },
  tagMistake: { backgroundColor: '#2d0a0a', borderWidth: 1, borderColor: '#ef444433' },
  tagExecution: { backgroundColor: '#052e16', borderWidth: 1, borderColor: '#22c55e33' },
  tagContext: { backgroundColor: '#1a1a2d', borderWidth: 1, borderColor: '#818cf833' },
  tagText: { fontSize: 12, color: '#ccc' },
  saveBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, backgroundColor: '#22c55e', borderRadius: 12, padding: 16, marginTop: 20 },
  saveBtnText: { color: '#000', fontSize: 16, fontWeight: '700' },
})
