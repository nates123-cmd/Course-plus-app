// RecorderContext.jsx — lifts the real mic recorder to app level so a live
// recording session survives navigation (the prototype used an external
// RecorderStore; here React state lives above the router). Holds the recorder
// hook plus session meta (title, home project, discussed projects, scratch
// notes, transcript lines, synthesized fields) and the phase machine that
// drives both the full Record screen and the FloatingRecorder mini-window.
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useApp } from './ctx'
import { useData } from './DataContext'
import { Icon, Btn } from './kit'
import { useRecorder, fmtClock, getRecovered, clearRecovered, tabAudioSupported, getPreferredMic, setPreferredMic } from './lib/recorder'
import { splitInlineSpeakers } from './lib/speakerSplit'
import { transcribeAudio } from './lib/transcribe'
import { transcribeInBrowser, transcribeInBrowserDetailed, browserWhisperSupported } from './lib/whisper'
import { labelChunks, enrollVoiceprint, hasVoiceprint, clearVoiceprint, diarizeSupported } from './lib/diarize'
import { synthesizeMeeting } from './lib/ai'
import { claudeCost } from './lib/claude'
import { createNote, updateNote, deleteNote, savedTranscriptLength } from './lib/db'
import { markdownToBlocks, blocksToText } from './lib/blocks'
import { seriesForTitle, buildSeriesAgenda, normalizeTitle } from './lib/seriesAgenda'
import { findMeetingNote, labelFromIso, todayIso, dateLabel } from './lib/meetingKey'

// One crash copy PER NOTE in localStorage (course.meetingDraft.<note id>). It is
// only ever read back when that same note is reopened and the copy is newer
// than the DB row — never hydrated on boot as "the draft". The old single
// global key (course.meetingDraft) is what made every new meeting open on top
// of whatever was typed last; it is migrated once and removed (see below).
const DRAFT_PREFIX = 'course.meetingDraft.'
const LEGACY_DRAFT_KEY = 'course.meetingDraft'
// Autosave cadence. Writes are ONE small cp_notes update each, only when the
// content actually changed, only after typing pauses — and at most one write
// per AUTOSAVE_MAX_MS while typing continuously. Nothing polls.
const AUTOSAVE_MS = 2500
const AUTOSAVE_MAX_MS = 20000

// AssemblyAI async transcription, USD per hour (Best/Universal tier, speaker
// diarization on). Nano tier (no good diarization) is ~$0.12/hr.
const TRANSCRIBE_USD_PER_HOUR = 0.27

const RecorderCtx = createContext(null)
export function useRecorderCtx() { return useContext(RecorderCtx) }

// phase: idle | recording | paused | transcribing | ready | synth | done
// recording/paused are owned by the recorder hook (status). The rest are the
// post-stop processing stages, tracked here in `proc`.
const PROC_IDLE = 'idle'

const emptySynth = { summary: '', actions: [], terms: [], people: [], tags: [], nextSteps: '' }

export function RecorderProvider({ go, children }) {
  const recorder = useRecorder()
  const { status, seconds, interrupted, tabMixed, storageWarn, getAnalyser } = recorder

  // Pin the current moment (dedupe within the same second). Works live + paused.
  const addPin = () => setPins((p) => p.some((x) => x.at === seconds) ? p : [...p, { at: seconds, label: '' }].sort((a, b) => a.at - b.at))
  const removePin = (at) => setPins((p) => p.filter((x) => x.at !== at))
  const { areaOfProject, reload, allProjects, projectById, notes: allNotes, noteById, series, seriesById, openTasksForSeries, openThreadsForSeries, areaById, upsertNoteLocal, removeNoteLocal } = useData()

  // post-recording processing phase (idle when not in a processing stage)
  const [proc, setProc] = useState(PROC_IDLE) // idle | transcribing | ready | synth | done
  const [error, setError] = useState(null)
  const [warn, setWarn] = useState(null) // soft warning (e.g. likely-truncated transcript)

  // session meta
  const [title, setTitle] = useState('')
  const [home, setHome] = useState(null)      // home project id, or null (pillar-only)
  const [pillar, setPillar] = useState(null)  // area id when no home project
  const [projects, setProjects] = useState([]) // discussed/linked project ids
  const [seriesId, setSeriesId] = useState(null) // bound recurring-meeting series, or null
  const [people, setPeople] = useState([])     // attendees + speakers (combined)
  const [agenda, setAgenda] = useState('')     // pre-meeting prep notes
  const [notes, setNotes] = useState('')       // live notes (highest-signal)
  const [source, setSource] = useState('paste') // transcript source: 'paste' | 'record'
  const [detail, setDetail] = useState('medium') // synthesis depth: low | medium | high (Medium is the default; Brief gave 3 bullets for a 2h meeting)
  // quick: one-tap record mode — hides all pre-fields, auto-synthesizes on stop
  // (detail='medium') and auto-fills title + a suggested project from the content.
  const [quick, setQuick] = useState(false)
  // transcription tuning (record mode only)
  const [speakers, setSpeakers] = useState(null) // expected speaker count (null = auto)
  const [diarize, setDiarize] = useState(true)   // speaker labels on/off
  // engine: 'cloud' = AssemblyAI edge fn (speaker labels). 'browser' = on-device
  // Whisper (private, free, no speaker labels). Falls back to cloud if unsupported.
  const [engine, setEngine] = useState('cloud')
  // tabAudio: also capture tab/system audio (browser calls) when supported.
  const [tabAudio, setTabAudio] = useState(false)
  // micId: the pinned input device ('' = browser/OS default). Device-level,
  // so it lives in localStorage rather than the per-note draft.
  const [micId, setMicIdState] = useState(() => getPreferredMic())
  const setMicId = (id) => { setMicIdState(id || ''); setPreferredMic(id || '') }
  // On-device speaker labeling (Me vs Computer) for the browser engine — needs a
  // one-time voice enrollment ([[lib/diarize]]). hasVoice tracks the stored
  // voiceprint; labelSpeakers is the per-session toggle (on once enrolled).
  const [hasVoice, setHasVoice] = useState(() => hasVoiceprint())
  const [labelSpeakers, setLabelSpeakers] = useState(() => hasVoiceprint())
  const [enrollStatus, setEnrollStatus] = useState('') // '' | 'loading-model' | 'embedding'
  const [labelPct, setLabelPct] = useState(0)           // per-segment labeling progress %
  // pins: timestamps (seconds) the user flagged mid-recording as "this matters".
  // Feed the synthesis as anchors + render as jump chips on the transcript.
  const [pins, setPins] = useState([]) // [{ at: seconds, label: '' }]
  const [tStatus, setTStatus] = useState('') // browser-engine sub-status: ''|'loading-model'|'transcribing'
  const [modelPct, setModelPct] = useState(0) // on-device model download %
  const [lines, setLines] = useState([]) // [{ sp, text, at }]
  const [transcriptText, setTranscriptText] = useState('')
  const [synth, setSynth] = useState(emptySynth)
  const [cost, setCost] = useState(null) // { transcribe, claude, total, usage, estimated }
  // The composer is a VIEW onto one cp_notes row. noteId is that row (assigned
  // on open, created in the DB on the first real content); meetingDate is the
  // meeting's calendar day, which is what identifies it — not the day typed.
  const [noteId, setNoteId] = useState(null)
  const [noteIncomplete, setNoteIncomplete] = useState(true)
  const [meetingDate, setMeetingDate] = useState(null) // "Sep 17, 2026"
  const [dateIso, setDateIso] = useState(null)         // "2026-09-17"
  const [saveState, setSaveState] = useState('idle')   // idle | dirty | saving | saved | error

  // The effective phase: recorder status wins while live/paused, otherwise the
  // processing stage. When the recorder is idle and we haven't started any
  // processing, the session is idle.
  const phase = status === 'recording' || status === 'paused' ? status : proc

  // setMeta(patch) — patch any combination of session meta fields.
  const setMeta = (patch) => {
    if (!patch) return
    if ('title' in patch) setTitle(patch.title)
    if ('home' in patch) setHome(patch.home)
    if ('pillar' in patch) setPillar(patch.pillar)
    if ('projects' in patch) setProjects(patch.projects)
    if ('seriesId' in patch) setSeriesId(patch.seriesId)
    if ('people' in patch) setPeople(patch.people)
    if ('agenda' in patch) setAgenda(patch.agenda)
    if ('notes' in patch) setNotes(patch.notes)
    if ('source' in patch) setSource(patch.source)
    if ('detail' in patch) setDetail(patch.detail)
    if ('quick' in patch) { setQuick(!!patch.quick); if (patch.quick) setSource('record') }
    if ('speakers' in patch) setSpeakers(patch.speakers)
    if ('diarize' in patch) setDiarize(patch.diarize)
    if ('engine' in patch) setEngine(browserWhisperSupported ? patch.engine : 'cloud')
    if ('tabAudio' in patch) setTabAudio(tabAudioSupported ? !!patch.tabAudio : false)
    if ('micId' in patch) setMicId(patch.micId)
  }

  // Run the chosen transcription engine on a blob → { text, lines }.
  // - cloud  : AssemblyAI, speaker-labeled (lines=null → parseLines downstream).
  // - browser: on-device Whisper. If speaker labeling is on + a voiceprint is
  //   enrolled, also runs WavLM diarization → labeled turns (Me / Computer).
  const runEngine = async (blob) => {
    setTStatus(''); setModelPct(0); setLabelPct(0)
    if (engine === 'browser' && browserWhisperSupported) {
      setTStatus('loading-model')
      const onModelProgress = ({ progress }) => setModelPct(Math.round(progress || 0))
      if (labelSpeakers && hasVoiceprint()) {
        const { text, audio, chunks } = await transcribeInBrowserDetailed(blob, { onStatus: setTStatus, onModelProgress })
        try {
          const turns = await labelChunks(audio, chunks, {
            meLabel: 'Me', themLabel: 'Computer', onStatus: setTStatus,
            onProgress: (p) => setLabelPct(Math.round(p * 100)),
          })
          if (turns && turns.length) {
            const lines = turns.map((tn, i) => ({ ...tn, at: fmtClock(i * 8 + 2) }))
            return { text: turns.map((tn) => `${tn.sp}: ${tn.text}`).join('\n\n'), lines }
          }
        } catch { /* labeling failed → fall back to the plain transcript */ }
        return { text, lines: null }
      }
      const text = await transcribeInBrowser(blob, { onStatus: setTStatus, onModelProgress })
      return { text, lines: null }
    }
    const text = await transcribeAudio(blob, { onStatus: () => setProc('transcribing'), speakersExpected: speakers, diarize })
    return { text, lines: null }
  }

  // Enroll / clear the user's voiceprint (one-time ~10s clip).
  const enrollVoice = async (blob) => {
    try {
      await enrollVoiceprint(blob, { onStatus: setEnrollStatus, onModelProgress: ({ progress }) => setModelPct(Math.round(progress || 0)) })
      setHasVoice(true); setLabelSpeakers(true); return true
    } catch (e) { setEnrollStatus(''); setError(humanize(e)); return false }
  }
  const clearVoice = () => { clearVoiceprint(); setHasVoice(false); setLabelSpeakers(false) }
  // On-device output has no diarization — render it as one un-attributed turn.
  const linesFor = (text) => engine === 'browser'
    ? (text ? [{ sp: 'Transcript', text, at: fmtClock(2) }] : [])
    : parseLines(text, people).map((l, i) => ({ ...l, at: fmtClock(i * 8 + 2) }))

  // ── Recovery & autosave ─────────────────────────────────────────
  const draftIdRef = useRef(null)       // stable cp_notes id for this draft
  const draftSavedRef = useRef(false)   // has the incomplete note been written?
  const hydratedRef = useRef(false)
  const [recoveredBlob, setRecoveredBlob] = useState(null) // orphaned interrupted-recording audio
  // Why the recovered audio is being held: 'interrupted' (reload mid-recording)
  // or 'silent' (the last recording was held back because nothing reached the
  // mic). Drives the card copy; 'silent' also carries the input label.
  const [recoveredReason, setRecoveredReason] = useState(null) // null | { kind, label, silentPct, mins }

  const meaningful = () => !!(title.trim() || notes.trim() || agenda.trim() || transcriptText.trim())

  // Boot: the composer starts EMPTY. Nothing is hydrated into it — an
  // unfinished meeting is a row in cp_notes and shows up as "Started" on the
  // Agenda, one tap to resume. The one-time job here is to rescue whatever the
  // old global draft key held: if it was already autosaved (has a note id) it
  // is safe to drop; if not, file it as an unfinished note so nothing is lost.
  useEffect(() => {
    if (hydratedRef.current) return
    hydratedRef.current = true
    try {
      const raw = localStorage.getItem(LEGACY_DRAFT_KEY)
      if (raw) {
        const d = JSON.parse(raw)
        const has = d && (d.notes || d.agenda || d.transcriptText)
        if (has && !d.draftNoteId) {
          createNote({
            id: crypto.randomUUID(), kind: 'meeting', title: (d.title || '').trim() || 'Untitled meeting',
            project: d.home || null, area: d.home ? (areaOfProject(d.home)?.id || null) : (d.pillar || null),
            projects: d.projects || [], people: d.people || [], agenda: (d.agenda || '').trim() || null,
            transcript: d.transcriptText || null, seriesId: d.seriesId || null,
            body: (d.notes || '').trim() ? markdownToBlocks(d.notes) : [],
            date: dateLabel(new Date()), updated: 'now', status: 0, incomplete: true,
          }).then(() => reload()).catch(() => {})
        }
        localStorage.removeItem(LEGACY_DRAFT_KEY)
      }
    } catch {}
    getRecovered().then((b) => { if (b && b.size) setRecoveredBlob(b) }).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Crash copy: this note's live fields to localStorage, keyed by note id, so a
  // killed tab mid-sentence loses nothing. Read back only by open() for the
  // same note, and only when newer than the DB row.
  useEffect(() => {
    if (!hydratedRef.current || !noteId) return
    const id = setTimeout(() => {
      try { localStorage.setItem(DRAFT_PREFIX + noteId, JSON.stringify({ savedAt: Date.now(), title, home, pillar, projects, seriesId, people, agenda, notes, source, engine, quick, transcriptText, lines, synth, pins })) } catch {}
    }, 500)
    return () => clearTimeout(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId, title, home, pillar, projects, people, agenda, notes, source, engine, quick, transcriptText, lines, synth, pins])

  // The note fields autosave writes (finalize adds actions on top). Synthesis
  // output is included only once it exists, so autosaving a reopened finished
  // meeting can never blank its summary.
  const noteFields = () => {
    const f = {
      kind: 'meeting', title: title.trim() || 'Untitled meeting',
      project: home || null, area: home ? (areaOfProject(home)?.id || null) : (pillar || null),
      projects: [...new Set([home, ...projects].filter(Boolean))],
      people: people || [], agenda: agenda.trim() || null, transcript: transcriptText || null,
      seriesId: seriesId || null,
      body: notes.trim() ? markdownToBlocks(notes) : [],
      date: meetingDate || dateLabel(new Date()),
      updated: 'now', status: noteIncomplete ? 0 : 2, incomplete: noteIncomplete,
    }
    if ((synth.summary || '').trim() || (synth.tags || []).length || (synth.nextSteps || '').trim()) {
      f.summary = synth.summary || ''; f.tags = synth.tags || []; f.nextSteps = synth.nextSteps || ''
    }
    return f
  }
  // Content worth a row. A bare title is not — tapping a meeting on the Agenda
  // just to look must not litter the library with empty notes.
  const hasContentOf = (f) => !!((f.body || []).length || f.agenda || f.transcript || f.summary || (f.people || []).length)

  // ── Autosave ────────────────────────────────────────────────────
  // The bound note is written whenever its fields change: debounced to a pause
  // in typing, capped at one write per AUTOSAVE_MAX_MS while typing never
  // pauses, skipped entirely when the snapshot equals what was last written,
  // never overlapping (a change during an in-flight write queues one more).
  // The result is also patched into DataContext locally, so the Library and
  // the Agenda reflect it without a refetch.
  const lastSavedRef = useRef(null)   // JSON of the fields last written
  const timerRef = useRef(null)
  const maxTimerRef = useRef(null)
  const inflightRef = useRef(false)
  const pendingRef = useRef(false)
  const skipNextRef = useRef(false)   // next change is a load, not an edit
  const frozenRef = useRef(false)     // finalize in progress — autosave stands down
  const saveNowRef = useRef(null)
  // Audio hold: the recording's chunks stay in IndexedDB after transcription
  // and are deleted only once the server is read back holding the transcript.
  // Until then a reload shows the "Interrupted recording found" card, and a
  // new recording refuses to start (start() would wipe the chunks).
  const audioPendingRef = useRef(false)
  const confirmAudioSaved = async (id, written) => {
    if (!audioPendingRef.current || !id) return
    const want = String(written || '').trim().length
    if (!want) return
    try {
      if (await savedTranscriptLength(id) >= want) {
        audioPendingRef.current = false
        await clearRecovered()
      }
    } catch { /* keep the audio; the next save retries */ }
  }
  const saveNow = async () => {
    const id = draftIdRef.current
    if (!id || frozenRef.current) return
    if (inflightRef.current) { pendingRef.current = true; return }
    const fields = noteFields(); const snap = JSON.stringify(fields)
    if (snap === lastSavedRef.current) { setSaveState('saved'); return }
    if (!draftSavedRef.current && !hasContentOf(fields)) { setSaveState('idle'); return }
    const wasNew = !draftSavedRef.current
    inflightRef.current = true; setSaveState('saving')
    try {
      if (wasNew) await createNote({ ...fields, id })
      else await updateNote(id, fields)
      upsertNoteLocal({ ...fields, id, updatedAt: new Date().toISOString() })
      await confirmAudioSaved(id, fields.transcript)
      // The composer may have switched meetings while this write was in the
      // air (open() flushes the old one first). Only the binding this write
      // belongs to gets marked saved — never the new one.
      if (draftIdRef.current === id) { if (wasNew) draftSavedRef.current = true; lastSavedRef.current = snap; setSaveState('saved') }
    } catch { if (draftIdRef.current === id) setSaveState('error') } // localStorage crash copy still holds it; next edit retries
    finally { inflightRef.current = false; if (pendingRef.current) { pendingRef.current = false; saveNowRef.current && saveNowRef.current() } }
  }
  useEffect(() => { saveNowRef.current = saveNow })
  const clearTimers = () => { clearTimeout(timerRef.current); clearTimeout(maxTimerRef.current); maxTimerRef.current = null }
  // Write now if anything is unsaved (leaving the tab, switching meetings, finishing).
  const flushSave = () => { clearTimers(); return saveNowRef.current ? saveNowRef.current() : Promise.resolve() }
  useEffect(() => {
    if (!noteId) return
    if (skipNextRef.current) { skipNextRef.current = false; lastSavedRef.current = JSON.stringify(noteFields()); setSaveState('saved'); return }
    if (JSON.stringify(noteFields()) === lastSavedRef.current) return
    setSaveState('dirty')
    clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => { clearTimeout(maxTimerRef.current); maxTimerRef.current = null; saveNowRef.current() }, AUTOSAVE_MS)
    if (!maxTimerRef.current) maxTimerRef.current = setTimeout(() => { maxTimerRef.current = null; clearTimeout(timerRef.current); saveNowRef.current() }, AUTOSAVE_MAX_MS)
    return () => clearTimeout(timerRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId, title, home, pillar, projects, people, agenda, notes, transcriptText, seriesId, synth, meetingDate, noteIncomplete])
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') flushSave() }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', flushSave)
    return () => { document.removeEventListener('visibilitychange', onHide); window.removeEventListener('pagehide', flushSave) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Warn before leaving while there's unsaved meeting content.
  useEffect(() => {
    const dirty = phase === 'recording' || phase === 'paused' || meaningful()
    if (!dirty) return
    const h = (e) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', h)
    return () => window.removeEventListener('beforeunload', h)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, title, notes, agenda, transcriptText])

  // Finalize: persist the COMPLETE note (clearing the incomplete flag), reusing
  // the draft row so there's no duplicate. Returns the note id.
  const finalizeNote = async (fields) => {
    const id = draftIdRef.current || (crypto?.randomUUID?.() || 'note-' + Date.now())
    frozenRef.current = true; clearTimers()
    while (inflightRef.current) await new Promise((r) => setTimeout(r, 40)) // never race an autosave
    const full = { ...fields, incomplete: false }
    try {
      if (draftSavedRef.current) await updateNote(id, full)
      else await createNote({ ...full, id })
    } catch (e) { frozenRef.current = false; throw e }
    draftIdRef.current = id; draftSavedRef.current = true; setNoteIncomplete(false)
    upsertNoteLocal({ ...full, id, updatedAt: new Date().toISOString() })
    await confirmAudioSaved(id, full.transcript)
    return id
  }

  // Discard: delete the autosaved incomplete row (if any) + wipe the draft.
  const discard = async () => {
    const id = draftIdRef.current
    frozenRef.current = true; clearTimers()
    try { if (draftSavedRef.current && id) { await deleteNote(id); removeNoteLocal(id) } } catch {}
    audioPendingRef.current = false
    clearRecovered().catch(() => {}) // explicit discard: the audio goes too
    clear()
  }

  // Recover the audio from an interrupted recording → transcribe into the draft.
  // The audio is only cleared once a transcript actually comes back — a failed
  // recovery (upload too large, network drop) used to delete the only copy of
  // the recording, so on failure the card stays up and the blob stays put.
  const recoverAudio = async () => {
    const blob = recoveredBlob
    if (!blob) return
    if (recoveredReason?.kind === 'silent') {
      // Held back by the silence gate this session: push it through the normal
      // path (appends to any existing transcript, runs the completeness check).
      setRecoveredBlob(null); setRecoveredReason(null)
      await stopAndTranscribe({ force: true, blob })
      return
    }
    setSource('record'); setError(null); setProc('transcribing')
    try {
      const { text, lines: dl } = await runEngine(blob)
      setTranscriptText(text)
      setLines(dl || linesFor(text))
      setProc('ready')
      setRecoveredBlob(null); setRecoveredReason(null)
      audioPendingRef.current = true // cleared by confirmAudioSaved once the server holds it
    } catch (e) { setError(humanize(e)); setProc('ready') }
  }
  // Save the orphaned audio to disk — the escape hatch when neither engine can
  // take it, so the recording is never trapped in IndexedDB.
  const downloadRecovered = () => {
    if (!recoveredBlob) return
    const ext = (recoveredBlob.type || '').includes('mp4') ? 'm4a' : (recoveredBlob.type || '').includes('ogg') ? 'ogg' : 'webm'
    const url = URL.createObjectURL(recoveredBlob)
    const a = document.createElement('a')
    a.href = url; a.download = `course-plus-recording.${ext}`
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 60000)
  }
  const dismissRecovered = () => { audioPendingRef.current = false; setRecoveredBlob(null); setRecoveredReason(null); clearRecovered().catch(() => {}) }

  // Rename a diarized speaker (e.g. "Speaker A" → "Nate") everywhere: the line
  // labels AND the raw transcript, so synthesis + the saved note use real names.
  const renameSpeaker = (from, to) => {
    const nm = String(to || '').trim()
    if (!nm || nm === from) return
    setLines((ls) => {
      const next = ls.map((l) => (l.sp === from ? { ...l, sp: nm } : l))
      setTranscriptText(next.map((l) => `${l.sp}: ${l.text}`).join('\n\n'))
      return next
    })
  }

  // Resume a saved (incomplete) meeting note back into the composer.
  const loadDraftFromNote = (n) => {
    if (!n) return
    draftIdRef.current = n.id; draftSavedRef.current = true
    setNoteId(n.id); setNoteIncomplete(!!n.incomplete); setMeetingDate(n.date || dateLabel(new Date())); setDateIso(null)
    frozenRef.current = false; lastSavedRef.current = null; skipNextRef.current = true; setSaveState('saved')
    setQuick(false)
    setTitle(n.title || ''); setHome(n.project || null); setPillar(n.project ? null : (n.area || null))
    setProjects(n.projects || []); setSeriesId(n.seriesId || null); setPeople(n.people || []); setAgenda(n.agenda || '')
    setNotes(blocksToText(n.body || [])); setSource(n.transcript ? 'record' : 'paste')
    // Split inline speaker markers here too, so a note saved before this existed
    // (one wall of text under one speaker) reads as turns when reopened.
    const tx = splitInlineSpeakers(n.transcript || '')
    setTranscriptText(tx)
    setLines(tx ? parseLines(tx, n.people || []).map((l, i) => ({ ...l, at: fmtClock(i * 8 + 2) })) : [])
    // Restore prior synthesis so reopening a finished meeting keeps its summary/
    // actions/tags/next-steps — and re-saving from the composer doesn't wipe them.
    const synthesized = !n.incomplete && !!(n.summary || (n.actions || []).length || (n.tags || []).length || (n.nextSteps && n.nextSteps.trim()))
    setSynth(synthesized
      ? { summary: n.summary || '', actions: (n.actions || []).map((a) => ({ text: a.text, owner: a.owner || 'me' })), terms: [], people: [], tags: n.tags || [], nextSteps: n.nextSteps || '' }
      : emptySynth)
    setCost(null); setError(null); setWarn(null)
    setProc(synthesized ? 'done' : (n.transcript ? 'ready' : PROC_IDLE))
  }

  // The bound note was just edited outside the composer (Note edit view): take
  // the saved version, or the composer's older copy would autosave over it.
  // One thing outranks the saved note: a transcript whose audio is still held,
  // because the server hasn't confirmed it. Dropping that text here would let a
  // later, shorter save pass confirmAudioSaved and delete the only audio.
  const rebindFresh = (fresh) => {
    staleRef.current = null
    clearTimers()
    const held = audioPendingRef.current ? (transcriptText || '').trim() : ''
    const heldLines = lines
    loadDraftFromNote(fresh)
    if (held && held !== (fresh.transcript || '').trim()) {
      setTranscriptText(held); setLines(heldLines); setSource('record'); setProc('ready')
      skipNextRef.current = false // not on the server yet: autosave it
    }
  }
  const staleRef = useRef(null) // id of a note edited elsewhere, until re-read
  const noteEdited = (id) => { staleRef.current = id }
  useEffect(() => {
    if (!staleRef.current || staleRef.current !== noteId) return
    if (status === 'recording' || status === 'paused' || proc === 'transcribing' || proc === 'synth') return
    const fresh = noteById(noteId)
    if (fresh) rebindFresh(fresh)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allNotes])

  // A crash copy newer than the DB row wins (the tab died before autosave ran).
  const applyLocalCopy = (id, updatedAt) => {
    try {
      const raw = localStorage.getItem(DRAFT_PREFIX + id)
      if (!raw) return false
      const d = JSON.parse(raw)
      if (!d || !(d.savedAt > (Date.parse(updatedAt || 0) || 0) + 1500)) return false
      setTitle(d.title || ''); setHome(d.home ?? null); setPillar(d.pillar ?? null)
      setProjects(d.projects || []); setSeriesId(d.seriesId ?? null); setPeople(d.people || []); setAgenda(d.agenda || '')
      setNotes(d.notes || ''); setSource(d.source || 'paste')
      setTranscriptText(d.transcriptText || ''); setLines(d.lines || []); setSynth(d.synth || emptySynth)
      setPins(Array.isArray(d.pins) ? d.pins : [])
      if (d.transcriptText) setProc('ready')
      skipNextRef.current = false // this IS an edit relative to the row — autosave it
      return true
    } catch { return false }
  }

  // ── open(target) — bind the composer to ONE meeting ─────────────
  // Every launch path (Agenda block, imminent popup, series page, New →
  // Meeting, Resume/Composer on a note, Quick record) lands here with what it
  // knows. Resolves to an existing cp_notes row (by id, or by title + calendar
  // day) or a fresh binding whose row is created on the first real content.
  // Idempotent for the meeting already bound, and a no-op while a recording,
  // transcription or synthesis is live — nothing can yank those away.
  const open = (target = {}) => {
    if (status === 'recording' || status === 'paused' || proc === 'transcribing' || proc === 'synth') return false
    const tIso = target.date || todayIso()
    const bare = !target.noteId && target.title == null && !target.series && !target.quick && !target.project
    if (bare) return true
    // reload: the caller just wrote this note (Note edit → Record), so re-read
    // it from the DB instead of keeping the bound copy, and DON'T flush that
    // stale copy first or it would overwrite the edits that were just saved.
    if (target.noteId && target.reload && target.noteId === noteId) {
      const fresh = noteById(target.noteId)
      if (fresh) { rebindFresh(fresh); return true }
    }
    if (target.noteId) { if (target.noteId === noteId) return true }
    else if (target.title != null && noteId && normalizeTitle(target.title) === normalizeTitle(title) && (!dateIso || dateIso === tIso)) return true
    else if (target.quick && noteId && quick) return true
    if (noteId) flushSave()
    frozenRef.current = false
    const existing = target.noteId ? noteById(target.noteId)
      : (target.title ? findMeetingNote(allNotes, { title: target.title, dateIso: tIso }) : null)
    if (existing) {
      loadDraftFromNote(existing)
      setDateIso(tIso)
      applyLocalCopy(existing.id, existing.updatedAt)
      return true
    }
    // fresh binding
    reset()
    setTitle(target.title || ''); setHome(null); setSeriesId(null); setSynth(emptySynth); setCost(null) // reset() keeps home; a new meeting must not inherit it
    const id = crypto.randomUUID()
    setNoteId(id); draftIdRef.current = id; draftSavedRef.current = false; setNoteIncomplete(true)
    setMeetingDate(labelFromIso(tIso)); setDateIso(tIso)
    lastSavedRef.current = null; skipNextRef.current = false; setSaveState('idle')
    setQuick(!!target.quick); if (target.quick) setSource('record')
    // Prefill: an explicit series, else the series this calendar title belongs
    // to — its defaults and the composed agenda (standing checklist + open
    // items), unless the launcher already composed one (series page AI prep).
    const s = target.series ? seriesById(target.series) : (target.title ? seriesForTitle(series, target.title) : null)
    const patch = {}
    if (target.project) patch.home = target.project
    if (s) {
      setSeriesId(s.id)
      if (!patch.home && s.project) patch.home = s.project
      else if (!patch.home && s.area) patch.pillar = s.area
      if ((s.projects || []).length) patch.projects = s.projects
      if ((s.people || []).length) patch.people = s.people
      const built = target.agenda != null ? target.agenda : buildSeriesAgenda({ series: s, openTasks: openTasksForSeries(s.id), openThreads: openThreadsForSeries(s.id) })
      if (built) patch.agenda = built
    } else if (target.agenda != null) patch.agenda = target.agenda
    if (!patch.home && !patch.pillar && areaById('arrow')) patch.pillar = 'arrow' // most meetings are Arrow
    setMeta(patch)
    return true
  }

  // Recording never wipes what the meeting already has: a second recording on
  // a meeting with a transcript APPENDS to it (see stopAndTranscribe). "Start
  // over" is reset(), an explicit button.
  const start = async () => {
    // recorder.start() wipes the stored chunks. Never let it eat audio whose
    // transcript hasn't been confirmed on the server: surface it instead.
    const held = await getRecovered()
    if (held && held.size) {
      if (!recoveredBlob) { setRecoveredBlob(held); setRecoveredReason(null) } // keep a 'silent' hold's card as is
      setError('The last recording hasn\u2019t been confirmed saved yet. Save this meeting, or Download / Recover / Discard the held audio at the top, before recording again.')
      return
    }
    setError(null); setWarn(null); setCost(null)
    setTStatus(''); setModelPct(0)
    setProc(PROC_IDLE)
    await recorder.start({ tabAudio, deviceId: micId })
  }
  const pause = () => recorder.pause()
  const resume = () => recorder.resume()

  // Parse a speaker-labeled transcript into turns. The hard part is real
  // Teams/Copilot output: "Kim Gehdes  10:23" — the timestamp must be stripped
  // off the speaker LABEL so every "Kim Gehdes <time>" collapses to ONE speaker
  // (not 59). We strip a leading or trailing timestamp from the label only (never
  // from the spoken text), reject a colon that's actually part of a time, and
  // match against the People list when given. Identical names = same speaker.
  const TIME_SRC = '\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?(?:\\s*[ap]\\.?m\\.?)?'
  const LEAD_TIME = new RegExp('^[\\[(]?\\s*(?:' + TIME_SRC + ')\\s*[\\])]?[\\s\\-–—]*', 'i')
  const TRAIL_TIME = new RegExp('[\\s\\-–—]*[\\[(]?\\s*(?:' + TIME_SRC + ')\\s*[\\])]?\\s*$', 'i')
  const TIME_ANYWHERE = new RegExp(TIME_SRC, 'i')
  const isTimeOnly = (s) => new RegExp('^[\\[(]?\\s*(?:' + TIME_SRC + ')\\s*[\\])]?$', 'i').test(String(s).trim())
  const stripTime = (s) => String(s).replace(LEAD_TIME, '').replace(TRAIL_TIME, '').replace(/[[\]()]/g, '').replace(/\s{2,}/g, ' ').trim()
  const parseLines = (text, names = []) => {
    const people = (names || []).map((n) => String(n).trim()).filter(Boolean)
    const lows = people.map((n) => n.toLowerCase())
    const matchName = (label) => {
      const l = stripTime(label).toLowerCase().replace(/[:,]+$/, '').trim()
      if (!l) return null
      for (let i = 0; i < lows.length; i++) {
        const nl = lows[i]
        if (l === nl || l.startsWith(nl + ' ') || l.startsWith(nl + ',')) return people[i]
        const lf = l.split(/\s+/)[0], nf = nl.split(/\s+/)[0]
        if (lf && lf === nf) return people[i]
      }
      if (/^speaker\s+\S+$/i.test(l)) return label.replace(/[:,]+$/, '').trim()
      return null
    }
    // heuristic name (no People list): Title-Case-ish, ≤4 words, not a sentence
    const heuristicName = (label) => {
      const nm = stripTime(label).replace(/[:,]+$/, '').trim()
      if (!nm || !/^[A-Za-z]/.test(nm) || nm.split(/\s+/).length > 4 || /[.!?]$/.test(nm) || isTimeOnly(nm)) return null
      if (!/^[A-Z]/.test(nm)) return null // names start capitalized; rejects "we meet at"
      return nm
    }
    const nameFromLabel = (label) => people.length ? matchName(label) : heuristicName(label)

    const raw = (text || '').replace(/\r/g, '')
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean)
    const out = []
    for (const rawLine of lines) {
      const line = rawLine.replace(LEAD_TIME, '').trim() // drop a leading timestamp
      if (!line || isTimeOnly(rawLine)) continue
      let who = null, rest = ''
      // a) "Name: text" — but only if the colon isn't part of a timestamp
      const ci = line.indexOf(':')
      if (ci > 0 && ci <= 48 && !TIME_ANYWHERE.test(line.slice(Math.max(0, ci - 2), ci + 4))) {
        const w = nameFromLabel(line.slice(0, ci))
        if (w) { who = w; rest = line.slice(ci + 1).trim() }
      }
      // b) "Name  10:23" or bare "Name" — strip a trailing timestamp, see if a name
      if (!who) {
        const noTrail = line.replace(TRAIL_TIME, '').trim()
        const hadTrailTime = noTrail !== line
        if (hadTrailTime || people.length) {
          const w = nameFromLabel(noTrail)
          if (w && stripTime(noTrail).split(/\s+/).length <= 4) { who = w; rest = '' }
        }
      }
      if (who) out.push({ sp: who, text: rest })
      else if (out.length) out[out.length - 1].text += (out[out.length - 1].text ? ' ' : '') + line
      else out.push({ sp: people.length ? 'Speaker' : 'Speaker A', text: line })
    }
    // merge consecutive turns by the same speaker, drop empty turns
    const merged = []
    for (const t of out) {
      if (merged.length && merged[merged.length - 1].sp === t.sp) merged[merged.length - 1].text += (t.text ? ' ' + t.text : '')
      else merged.push({ ...t })
    }
    return merged.filter((x) => (x.text || '').trim())
  }

  // Stop the recorder → blob, then transcribe (speaker-labeled) and parse.
  // force = transcribe even though the silence gate would hold the audio back.
  const stopAndTranscribe = async ({ force = false, blob: given = null } = {}) => {
    setError(null)
    let blob = given
    if (!blob) {
      try { blob = await recorder.stop() } catch (e) { setError(humanize(e)); setProc(PROC_IDLE); return }
    }
    if (!blob || !blob.size) { setError('No audio was captured.'); setProc(PROC_IDLE); return }
    const stats = recorder.getStats()
    const mins = Math.max(1, Math.round(seconds / 60))
    // Silence gate: a recording that was near-silent for almost all of its
    // length is a dead or wrong input, not a quiet meeting. Sending it to the
    // transcriber returns a few hundred words of hallucinated filler that LOOKS
    // like a transcript (seen Oct 8–9 2026: "3 liters of lotion" in a Citrix
    // pricing session). Hold the audio instead and say which mic it came from;
    // the user can still download it or transcribe anyway.
    if (!force && seconds >= 60 && stats.samples >= 20 && stats.silentFrac >= 0.9) {
      const silentPct = Math.round(stats.silentFrac * 100)
      setRecoveredBlob(blob)
      setRecoveredReason({ kind: 'silent', label: stats.label, silentPct, mins })
      setError(`Nothing reached the mic${stats.label ? ` (${stats.label})` : ''} for ${silentPct}% of this ${mins}-min recording, so it wasn't sent for transcription. `
        + 'Check the input device below, then record again — or recover the audio anyway.')
      setProc(PROC_IDLE)
      return
    }
    setProc('transcribing')
    try {
      const { text, lines: dl } = await runEngine(blob)
      // diarized turns when available; else rough evenly-spaced timestamps
      const segLines = dl || linesFor(text)
      // Never persist an empty transcript when we actually have labeled turns:
      // rebuild the text from the lines so the saved note keeps the words.
      const segText = text || segLines.map((l) => (l.sp ? `${l.sp}: ${l.text}` : l.text)).join('\n\n')
      // Append to an existing transcript (a meeting recorded in two sittings, or
      // more recorded onto a saved one) instead of replacing it.
      const prev = (transcriptText || '').trim()
      const txt = prev ? `${prev}\n\n${segText}` : segText
      const withAt = prev ? [...lines, ...segLines] : segLines
      setLines(withAt)
      setTranscriptText(txt)
      // Completeness check: ~120 wpm is normal speech. If the transcript is far
      // short of what the elapsed time implies (or the tab went background), the
      // audio capture likely paused — warn so the user doesn't trust a partial.
      const words = (segText || '').split(/\s+/).filter(Boolean).length
      const expected = (seconds / 60) * 120
      if (seconds > 120 && (interrupted || words < expected * 0.4)) {
        const silentPct = Math.round((stats.silentFrac || 0) * 100)
        const mic = stats.label ? ` (${stats.label})` : ''
        const why = silentPct >= 50
          ? `The mic${mic} delivered silence for ${silentPct}% of it — a dead or wrong input device, so the words here may be the transcriber guessing. Pick the right mic below before the next recording.`
          : interrupted ? 'The tab went to the background mid-recording, so it may be missing audio. Keep this tab in front (and the screen on) while recording.'
          : `Audio capture likely paused${mic ? ` on${mic}` : ''}, so it may be missing audio. Keep this tab in front (and the screen on) while recording.`
        setWarn(`This transcript looks short — ~${words.toLocaleString()} words for a ${mins}-min recording. ${why}`)
      } else setWarn(null)
      setSource('record')
      setProc('ready')
      audioPendingRef.current = true // keep the audio until the server is read back holding this transcript
      // Quick mode: go straight to synthesis (medium) — no manual Synthesize tap.
      // Pass the local txt/withAt since setState hasn't flushed yet this tick.
      if (quick) await doSynth({ text: txt, lineList: withAt, detailLevel: 'medium', quick: true })
    } catch (e) {
      setError(humanize(e))
      setProc(PROC_IDLE)
    }
  }

  // Paste path — a transcript from Copilot / Teams (real names, no AssemblyAI).
  const setTranscriptFromPaste = (text) => {
    // Tools that mark turns INLINE ("… Speaker 2 Yeah. Speaker 1 I don't know …")
    // give parseLines nothing to split on, so the whole transcript lands as one
    // line under one speaker. Insert the breaks first. No-op on a transcript that
    // already has its turns on separate lines, and idempotent — this runs again
    // on every keystroke and whenever the People list changes.
    const t = splitInlineSpeakers((text || '').trim()).trim()
    setSource('paste'); setWarn(null)
    if (!t) { setTranscriptText(''); setLines([]); setProc(PROC_IDLE); return }
    setTranscriptText(t)
    setLines(parseLines(t, people).map((l, i) => ({ ...l, at: fmtClock(i * 8 + 2) })))
    setProc('ready')
  }

  // Synthesize → bullet summary + actions + tags, weighting the user's live notes.
  // Args can override the state values (so it can run inside stopAndTranscribe
  // before setState has flushed): text, detailLevel, lineList. isQuick also asks
  // the model for a title + a best-fit project and auto-fills both.
  const doSynth = async ({ text, detailLevel, lineList, quick: isQuick = false } = {}) => {
    const tx = text != null ? text : transcriptText
    if (!tx && !notes.trim()) return
    setError(null)
    setProc('synth')
    try {
      const ll = lineList || lines
      const speakerLabels = [...new Set(ll.map((l) => l.sp))]
      const pinStamps = pins.map((p) => fmtClock(p.at))
      const dl = detailLevel || detail
      // Quick mode: offer the model the live (non-archived) projects to file under.
      const projectOptions = isQuick
        ? allProjects().filter((p) => p.status !== 'archived').map((p) => ({ id: p.id, name: p.name, area: areaOfProject(p.id)?.name || '' }))
        : []
      const s = await synthesizeMeeting({ liveNotes: notes, agenda, transcript: tx, people, speakerLabels, detail: dl, pins: pinStamps, projectOptions })
      setSynth({ summary: s.summary || '', actions: s.actions || [], terms: [], people: [], tags: s.tags || [], nextSteps: s.nextSteps || '' })
      // Apply Claude's speaker-name guesses (leads with the People list; else inferred).
      if (s.speakers && typeof s.speakers === 'object') {
        for (const [label, name] of Object.entries(s.speakers)) { if (name && String(name).trim() && label !== name) renameSpeaker(label, name) }
      }
      // Quick mode auto-fill — only when the user hasn't already set the field.
      if (isQuick) {
        if (s.title && !title.trim()) setTitle(s.title)
        if (s.project && !home) {
          const p = projectById(s.project) // validate the id is real before applying
          if (p) { setHome(p.id); setProjects((xs) => [...new Set([p.id, ...xs])]) }
        }
      }
      // Paste path is free; only cloud in-app recording incurs AssemblyAI cost
      // (on-device Whisper is free).
      const transcribe = source === 'record' && engine === 'cloud' ? (seconds / 3600) * TRANSCRIBE_USD_PER_HOUR : 0
      const claude = claudeCost(s.usage)
      setCost({ transcribe, claude, total: transcribe + claude, usage: s.usage || null, estimated: !!(s.usage && s.usage.estimated) })
      setProc('done')
    } catch (e) {
      setError(humanize(e))
      setProc('ready') // fall back so the user can retry synth
    }
  }
  const synthesize = () => doSynth({})

  // reset() — back to idle, keep title/home so the user can re-record.
  const reset = () => {
    setProc(PROC_IDLE)
    setError(null)
    setLines([]); setTranscriptText(''); setSynth(emptySynth); setCost(null); setPins([])
    setProjects([]); setPeople([]); setAgenda(''); setNotes(''); setPillar(null); setWarn(null); setSource('paste')
  }

  // clear() — full teardown after a save/discard (drops title + the draft copies).
  const clear = () => {
    clearTimers()
    const id = draftIdRef.current
    reset()
    setTitle(''); setSeriesId(null); setQuick(false)
    setNoteId(null); setNoteIncomplete(true); setMeetingDate(null); setDateIso(null); setSaveState('idle')
    draftIdRef.current = null; draftSavedRef.current = false; lastSavedRef.current = null; frozenRef.current = false
    setRecoveredBlob(null); setRecoveredReason(null)
    try { if (id) localStorage.removeItem(DRAFT_PREFIX + id) } catch {}
    // Audio is NOT cleared here: confirmAudioSaved already did it if the save
    // landed with the transcript; otherwise it stays for the recovery card.
    audioPendingRef.current = false
  }

  const value = useMemo(() => ({
    phase, seconds, error, warn, interrupted,
    title, home, pillar, projects, seriesId, people, agenda, notes, source, detail, quick, lines, transcriptText, synth, cost,
    speakers, diarize, recoveredBlob, recoveredReason,
    micId, inputLabel: recorder.inputLabel, silentFor: recorder.silentFor,
    noteId, noteIncomplete, meetingDate, saveState, open, noteEdited, flushSave,
    engine, browserWhisperSupported, tStatus, modelPct,
    diarizeSupported, hasVoice, labelSpeakers, setLabelSpeakers, enrollVoice, clearVoice, enrollStatus, labelPct,
    tabAudio, tabAudioSupported, tabMixed, storageWarn, getAnalyser,
    pins, addPin, removePin,
    setMeta, setProjects, setError, setWarn, setTranscriptFromPaste,
    start, pause, resume, stopAndTranscribe, synthesize, reset, clear,
    finalizeNote, discard, recoverAudio, dismissRecovered, downloadRecovered, loadDraftFromNote, renameSpeaker,
  }), [phase, seconds, error, warn, interrupted, title, home, pillar, projects, seriesId, people, agenda, notes, source, detail, quick, lines, transcriptText, synth, cost, speakers, diarize, recoveredBlob, engine, tStatus, modelPct, hasVoice, labelSpeakers, enrollStatus, labelPct, tabAudio, tabMixed, storageWarn, pins, noteId, noteIncomplete, meetingDate, dateIso, saveState, allNotes, series, recoveredReason, micId, recorder.inputLabel, recorder.silentFor])

  return <RecorderCtx.Provider value={value}>{children}</RecorderCtx.Provider>
}

function humanize(e) {
  const msg = String(e?.message || e || 'Something went wrong')
  if (/not signed in/i.test(msg)) return 'Sign in to transcribe recordings.'
  if (/permission|denied|getUserMedia/i.test(msg)) return 'Microphone access was blocked.'
  return msg
}

// ── Floating mini-recorder — shown on every screen except Record while live ──
export function FloatingRecorder() {
  const { t, f, route, go } = useApp()
  const { projectById } = useData()
  const rec = useRecorderCtx()
  if (!rec) return null
  const { phase, seconds, title, home } = rec
  if (phase === 'idle' || route.screen === 'record' || route.screen === 'meeting') return null

  const live = phase === 'recording'
  const homeProj = projectById(home)
  const label = (title || '').trim() || 'Untitled meeting'
  const status = live ? 'Recording' : phase === 'paused' ? 'Paused'
    : phase === 'transcribing' ? 'Transcribing…' : phase === 'ready' ? 'Ready to synthesize'
    : phase === 'synth' ? 'Synthesizing…' : 'Synthesized — tap to save'
  const busy = phase === 'transcribing' || phase === 'synth'
  const open = () => go({ screen: 'record' }) // bare: the composer keeps the bound meeting

  return <div style={{ position: 'fixed', zIndex: 460, width: 'min(286px, calc(100vw - 32px))',
    right: 'max(16px, env(safe-area-inset-right))', bottom: 'calc(16px + env(safe-area-inset-bottom))',
    background: t.card, border: '1px solid ' + (live ? t.riskLine : t.line2), borderRadius: 'calc(14px * var(--rs))',
    boxShadow: t.shadow, overflow: 'hidden' }}>
    <div onClick={open} title="Return to recording" style={{ display: 'flex', alignItems: 'center', gap: 11,
      padding: '11px 13px', cursor: 'pointer', background: live ? t.riskBg : 'transparent' }}>
      <span className={live ? 'rec-pulse' : undefined} style={{ position: 'relative', width: 34, height: 34, borderRadius: 'calc(9px * var(--rs))', flex: 'none', display: 'flex',
        alignItems: 'center', justifyContent: 'center', background: t.card, border: '1px solid ' + (live ? t.riskLine : t.line) }}>
        {busy ? <Icon n="loader-2" s={17} c={t.accent} />
          : <Icon n="microphone" s={17} c={live ? t.risk : t.t2} />}
      </span>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
          <span style={{ fontFamily: f.meta, fontSize: 14, fontWeight: 600, color: t.t1, fontVariantNumeric: 'tabular-nums' }}>{fmtClock(seconds)}</span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontFamily: f.ui, fontSize: 11,
            fontWeight: 600, color: live ? t.risk : t.t3 }}>
            {live && <span style={{ width: 6, height: 6, borderRadius: 'calc(3px * var(--rs))', background: t.risk }} />}
            {status}</span>
        </div>
        <div style={{ fontFamily: f.ui, fontSize: 12, fontWeight: 500, color: t.t2, marginTop: 1, overflow: 'hidden',
          textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}{homeProj ? ' · ' + homeProj.name : ''}</div>
      </div>
      <Icon n="arrow-up-right" s={15} c={t.t3} />
    </div>
    {(phase === 'recording' || phase === 'paused') && <div style={{ display: 'flex', alignItems: 'center', gap: 7,
      padding: '9px 13px', borderTop: '1px solid ' + t.line }}>
      <Btn kind="outline" size="sm" icon="pin" onClick={(e) => { e.stopPropagation(); rec.addPin() }} title="Mark this moment">Pin</Btn>
      {live ? <Btn kind="outline" size="sm" icon="player-pause" onClick={(e) => { e.stopPropagation(); rec.pause() }}>Pause</Btn>
        : <Btn kind="outline" size="sm" icon="player-play" onClick={(e) => { e.stopPropagation(); rec.resume() }}>Resume</Btn>}
      <div style={{ flex: 1 }} />
      <button onClick={(e) => { e.stopPropagation(); rec.stopAndTranscribe() }} title="Stop & transcribe"
        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontFamily: f.ui, fontSize: 12.5, fontWeight: 600,
          color: t.risk, background: t.riskBg, border: '1px solid ' + t.riskLine, borderRadius: 'calc(8px * var(--rs))', padding: '6px 11px', cursor: 'pointer' }}>
        <span style={{ width: 11, height: 11, borderRadius: 'calc(3px * var(--rs))', background: t.risk }} />Stop</button>
    </div>}
  </div>
}
