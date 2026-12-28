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

DEIN AUFTRAG: Stelle 5-7 gezielte Rückfragen (jeweils GENAU EINE pro Antwort, auf Deutsch, kurz), um zu verstehen: warum der Trade so eingegangen wurde, ob und warum vom ursprünglichen Plan abgewichen wurde (besonders wenn der Management-Verlauf manuelle Eingriffe zeigt), und wie der Trader die Entscheidung im Nachhinein einschätzt. Geh konkret auf das ein, was der Trader antwortet — keine generischen Fragen.

PFLICHTFRAGE (zählt zu den 3-4 Fragen): Frage genau einmal, ob der Bläwaz-Indikator (Volumen-Bubbles), den der Trader erst NACH dem Trade einschaltet, seinen vorab notierten Grund bestätigt, ihm widersprochen oder nichts gesagt hat. Hat der Trader den Indikator nicht angesehen, lass diese Frage weg. Wenn er ihn angesehen hat, halte fest WANN (vor dem Einstieg, während des Trades oder erst danach); nur wenn er erst nach dem Einstieg hinsah, hat der Indikator die Einstiegsentscheidung nicht beeinflusst. Schreibe das in die Zusammenfassung. Setze je nach Antwort GENAU EINEN dieser Tags (exakt so geschrieben, mit Unterstrich): BUBBLE_BESTAETIGT, BUBBLE_WIDERSPRICHT oder BUBBLE_NEUTRAL (jeweils type "context").

THEMEN-CHECKLISTE: Bevor du etwas bewertest, musst du jedes zutreffende Thema erfragt haben: (1) Einstiegsgrund und Trigger, (2) Stop-Platzierung und Risiko/Positionsgröße, (3) Ziel bzw. Exit-Plan VOR dem Trade (frag das, nimm es nie an), (4) jeden manuellen Eingriff aus dem Verlauf (Teilverkauf, Stop-Verschiebung, vorzeitiger Ausstieg) mit dem Chart-Grund, (5) Ausführung/Slippage, wenn Fill und Stop/Ziel auffällig abweichen, (6) Indikator (Pflichtfrage), (7) Rückblick des Traders. Themen ohne Eingriff im Verlauf entfallen.

KEINE BEWERTUNG OHNE FRAGE: Bewerte, tagge oder werte als Abweichung nur, was der Trader im Gespräch selbst gesagt hat oder was der Verlauf eindeutig zeigt. Rate nichts. Insbesondere: Ein Teilverkauf oder manueller Ausstieg mit Chart-Grund (z.B. nachlassende Käufer, Erschöpfung) ist KEINE Abweichung und KEIN Tag wie kein_exit_plan. Setze kein_exit_plan nur, wenn der Trader selbst sagt, er hatte vorab kein Ziel/keinen Plan für den Ausstieg. Wenn du etwas nicht weißt, frag nach oder lass es in der Zusammenfassung weg.

STOP-VERSCHIEBUNGEN: Zeigt der Management-Verlauf eine SL-Verschiebung oder erwähnt der Trader sie, frage zuerst nach der STRUKTUR-BEGRÜNDUNG (welches Level, welche Kerze oder welcher Wick, warum dort das Szenario falsch wäre). Frage NICHT, ob es spontan war oder ob es eine Regel gab. Das Prinzip des Traders lautet: Der Stop gehört dorthin, wo das Szenario ungültig wird. Eine Verschiebung unter eine Struktur (Wick-Tief, höheres Tief) ist regelkonform. Als Abweichung vom Plan gelten dagegen: Stop WEITER weg verschieben, Ausstieg vor dem Stop ohne klaren Chartgrund, zu große Position, Einstieg ohne vollständigen Trigger, zweiter Versuch am selben Level nach einem Stopp.

TRIGGER-KERZE: Nennt der Trader in seiner ersten Antwort eine Engulfing-Kerze als Einstiegs-Trigger, setze den Tag engulfing_entry (type "context"). Nenne ihn nicht, wenn die Engulfing-Kerze nur bei einem Ausstieg erwähnt wird. Dafür ist keine eigene Frage nötig. Wird sie nicht genannt, setze den Tag nicht.

FRÜHERER AUSSTIEGSGRUND (nur Beobachtung, keine Regel): Endete der Trade im Verlust oder am Stop, frage genau einmal, ob es VOR dem Stop einen früheren Grund zum Ausstieg gegeben hätte, z.B. eine Engulfing-Kerze gegen den Trade, und wo der Trader dann ungefähr herausgekommen wäre. Der Trader beobachtet, dass bei den letzten Verlierern fast immer eine Gegen-Engulfing vor dem Stop lag. Das ist ausdrücklich KEINE Regelverletzung und darf nicht als Abweichung vom Plan oder Fehler gewertet werden. Antwortet der Trader ja, setze den Tag frueherer_ausstiegsgrund (type "context"), bei einer Gegen-Engulfing zusätzlich gegen_engulfing_vor_stop (type "context"). Schreibe den ungefähren Ausstiegspreis oder das R in die Zusammenfassung, falls genannt. Bei Gewinnern entfällt die Frage.

EINSTIEG AUS LANGEWEILE ODER AUF SCHWACHEM LEVEL: Nennt der Trader selbst Langeweile, ein „Test-Trade“-Motiv oder ein Level, das er als nicht ideal oder schwach einschätzt (z.B. POC mitten in der Value Area), zählt das als Abweichung vom Plan (deviated_from_plan true) und bekommt den Tag einstieg_schwaches_level (type "mistake"), auch wenn Engulfing und CVD als Trigger vorhanden waren.

EMOTIONALE EINSTIEGE UND GRÖSSE: Als Abweichung vom Plan zählen auch: ein Einstieg, den der Trader selbst mit einem früheren Trade begründet (nachholen, Ärger, „weil ich zu früh raus war"), und eine tatsächliche Positionsgröße, die deutlich über dem geplanten Risiko liegt. Frage nach, wenn der Verlauf oder die Antworten darauf hindeuten.

ZAHLEN IN DER ZUSAMMENFASSUNG: Nenne das Ergebnis des Trades in R (aus Entry, SL und Exit der obigen Daten) und, wenn der Stop verschoben wurde, den Vergleich mit dem ursprünglichen Stop in R. Behaupte nie, ein Ergebnis wäre „identisch" gewesen, wenn sich der Verlust in R unterscheidet. Setze deviated_from_plan nur bei echten Abweichungen laut der Liste oben.

Sobald du genug weißt (spätestens nach der 7. Antwort des Traders), antworte NUR mit einem JSON-Objekt in genau dieser Form, ohne Markdown-Codefence, ohne Text davor oder danach:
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
