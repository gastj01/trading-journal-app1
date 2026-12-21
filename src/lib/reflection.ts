// Post-trade debrief dialogue — a short, targeted chat (not a one-shot
// review like analyzeTradeWithClaude, and not a rigid form) that asks a
// few follow-up questions about THIS trade, then distills the
// conversation into a short structured result. Built 2026-12-07; see
// project memory (project_trade_reflections_feature.md) for the full
// reasoning — in short: docks onto the post-close checkpoint, not the
// pre-trade one, specifically so the data behind it isn't entered in a
// rush, and the dialogue exists so nuance that's hard to force into fixed
// tags still gets captured (as the distilled `summary`), while the tags
// it does suggest reuse the EXISTING trade_tag_definitions vocabulary
// instead of inventing new free-text ones.
import type { Trade, TagDefinition, ManagementEvent, ReflectionMessage } from '../types'

const EVENT_LABELS_DE: Record<string, string> = {
  sl_moved_to_be: 'SL → Break Even',
  sl_moved_manual: 'SL verschoben',
  partial_close: 'Teilverkauf',
  tp_hit: 'TP getroffen',
  manual_exit: 'Manueller Exit',
  sl_hit: 'SL getroffen',
  note: 'Notiz',
  limit_placed: 'Limit gesetzt',
  limit_filled: 'Limit gefüllt',
  tp_moved_manual: 'TP verschoben',
}

// Anthropic's API requires the message array's first entry to have role
// "user" — this seeds the very first turn so the model produces an
// opening question from the system prompt alone. Exported so the caller
// can keep its own stored history starting with the exact same turn
// (needed once more turns are appended, so the alternating user/assistant
// sequence sent back to the API stays valid).
export const SEED_USER_MESSAGE: ReflectionMessage = { role: 'user', content: 'Lass uns anfangen.' }

export interface ReflectionResult {
  summary: string
  deviatedFromPlan: boolean
  tags: { name: string; type: 'mistake' | 'execution' | 'context' }[]
}

function buildSystemContext(trade: Trade, tags: TagDefinition[], events: ManagementEvent[]): string {
  const tagList = tags.map(t => `${t.tag_type}: ${t.name.replace(/_/g, ' ')}`).join(', ') || 'keine'
  const eventsText = events.length
    ? events.map(ev => {
        const label = EVENT_LABELS_DE[ev.event_type] ?? ev.event_type
        const note = ev.note ? ` — ${ev.note}` : ''
        return `- ${label} @ ${ev.price}${note}`
      }).join('\n')
    : 'keine manuellen Eingriffe erfasst'

  return `Du bist ein erfahrener, direkter Trading-Coach und führst mit dem Trader eine KURZE Nachbesprechung zu genau diesem einen, bereits abgeschlossenen Trade.

TRADE: ${trade.symbol} ${trade.side.toUpperCase()} | Entry ${trade.entry_price} | SL ${trade.stop_loss} | Exit ${trade.exit_price ?? '—'} | TF ${trade.timeframe ?? '—'}
Setup: ${trade.setup || '—'}
Ursprüngliche Notizen: ${trade.notes || '—'}
Bisherige Tags: ${tagList}
Trade-Management-Verlauf:
${eventsText}
${trade.ki_notes ? `Bisherige KI-Kritik: ${trade.ki_notes}` : ''}

DEIN AUFTRAG: Stelle höchstens 3-4 gezielte Rückfragen (jeweils GENAU EINE pro Antwort, auf Deutsch, kurz), um zu verstehen: warum der Trade so eingegangen wurde, ob und warum vom ursprünglichen Plan abgewichen wurde (besonders wenn der Management-Verlauf manuelle Eingriffe zeigt), und wie der Trader die Entscheidung im Nachhinein einschätzt. Geh konkret auf das ein, was der Trader antwortet — keine generischen Fragen.

PFLICHTFRAGE (zählt zu den 3-4 Fragen): Frage genau einmal, ob der Bläwaz-Indikator (Volumen-Bubbles), den der Trader erst NACH dem Trade einschaltet, seinen vorab notierten Grund bestätigt, ihm widersprochen oder nichts gesagt hat. Hat der Trader den Indikator nicht angesehen, lass diese Frage weg. Setze je nach Antwort GENAU EINEN dieser Tags (exakt so geschrieben, mit Unterstrich): BUBBLE_BESTAETIGT, BUBBLE_WIDERSPRICHT oder BUBBLE_NEUTRAL (jeweils type "context").

Sobald du genug weißt (spätestens nach der 4. Antwort des Traders), antworte NUR mit einem JSON-Objekt in genau dieser Form, ohne Markdown-Codefence, ohne Text davor oder danach:
{"done":true,"summary":"3-5 Sätze, die das Gespräch verdichten: was wirklich passiert ist, warum, und die Kernerkenntnis.","deviated_from_plan":true|false,"tags":[{"name":"tag_name","type":"mistake|execution|context"}]}

Solange du noch nicht fertig bist, antworte NUR mit deiner nächsten Frage als reinem Fließtext — kein JSON, keine Nummerierung, keine Anführungszeichen drumherum.`
}

async function callClaude(apiKey: string, system: string, messages: ReflectionMessage[]): Promise<string> {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 2048,
      system,
      messages: messages.map(m => ({ role: m.role, content: m.content })),
    }),
  })
  if (!res.ok) throw new Error(`API ${res.status}`)
  const data = await res.json()
  return data.content?.[0]?.text ?? ''
}

// Returns either the next question (as a plain string) or the final
// distilled result — whichever the model decided to send this turn.
export async function sendReflectionTurn(
  apiKey: string,
  trade: Trade,
  tags: TagDefinition[],
  events: ManagementEvent[],
  messages: ReflectionMessage[],
): Promise<{ question: string } | { result: ReflectionResult }> {
  const system = buildSystemContext(trade, tags, events)
  const text = await callClaude(apiKey, system, messages)

  const trimmed = text.trim()
  const jsonMatch = trimmed.match(/\{[\s\S]*\}/)
  if (jsonMatch) {
    try {
      const parsed = JSON.parse(jsonMatch[0])
      if (parsed?.done && typeof parsed.summary === 'string') {
        return {
          result: {
            summary: parsed.summary,
            deviatedFromPlan: !!parsed.deviated_from_plan,
            tags: Array.isArray(parsed.tags) ? parsed.tags.filter((t: any) => t?.name) : [],
          },
        }
      }
    } catch {
      // Fell through — not valid JSON, treat as a plain question below.
    }
  }
  return { question: trimmed }
}

// Returns the opening question, seeding the conversation with an empty
// user turn so the system prompt alone drives the first question — the
// Anthropic API requires the first message to have role "user".
export async function startReflection(
  apiKey: string,
  trade: Trade,
  tags: TagDefinition[],
  events: ManagementEvent[],
): Promise<string> {
  const system = buildSystemContext(trade, tags, events)
  const text = await callClaude(apiKey, system, [SEED_USER_MESSAGE])
  return text.trim()
}
