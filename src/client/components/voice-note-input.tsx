import { useEffect, useRef, useState } from "preact/hooks";
import { Mic, MicOff, Plus, Send, X } from "lucide-preact";
import { api } from "../api";
import { useBackHandler } from "../hooks/use-back-layer";
import type { QuickNotePreset } from "../types";

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: SpeechRecognitionAlternativeLike;
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}
interface SpeechRecognitionErrorEventLike {
  error?: string;
}
interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

function createSpeechRecognition(): SpeechRecognitionLike | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
  if (!Ctor) return null;
  return new Ctor();
}

export function VoiceNoteInput({
  onSubmitNote,
  placeholder = "Add technician note or tap mic to dictate...",
  compact = false,
}: {
  onSubmitNote: (content: string) => Promise<void>;
  placeholder?: string;
  compact?: boolean;
}) {
  const [text, setText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [listening, setListening] = useState(false);
  const [micError, setMicError] = useState<string | null>(null);
  const [presets, setPresets] = useState<QuickNotePreset[]>([]);
  const [addingPreset, setAddingPreset] = useState(false);
  const [newLabel, setNewLabel] = useState("");
  const [newContent, setNewContent] = useState("");
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const speechSupported = useRef<boolean>(Boolean(createSpeechRecognition()));

  useBackHandler(addingPreset, () => {
    setAddingPreset(false);
    return true;
  });

  useBackHandler(listening, () => {
    try {
      recognitionRef.current?.stop();
    } catch {
      // Ignore stop error
    }
    setListening(false);
    return true;
  });

  const loadPresets = async () => {
    try {
      const data = await api<{ presets: QuickNotePreset[] }>("GET", "/api/quick-notes");
      setPresets(data.presets || []);
    } catch {
      // Offline or not yet cached — graceful empty state
    }
  };

  useEffect(() => {
    void loadPresets();
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // Ignore stop errors
      }
    };
  }, []);

  const toggleVoice = () => {
    if (listening) {
      recognitionRef.current?.stop();
      setListening(false);
      return;
    }
    setMicError(null);
    const rec = createSpeechRecognition();
    if (!rec) return;
    rec.continuous = true;
    rec.interimResults = false;
    rec.lang = "en-US";
    rec.onresult = (ev) => {
      let chunk = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        if (ev.results[i]?.isFinal) {
          chunk += ev.results[i][0]?.transcript || "";
        }
      }
      if (chunk.trim()) {
        setText((prev) => (prev ? `${prev.trim()} ${chunk.trim()}` : chunk.trim()));
      }
    };
    rec.onerror = (ev) => {
      setListening(false);
      const code = ev?.error || "";
      if (code === "not-allowed" || code === "service-not-allowed") {
        setMicError("Microphone permission blocked. Allow microphone access in browser settings to dictate.");
      } else if (code === "audio-capture") {
        setMicError("No microphone input device detected.");
      } else if (code && code !== "aborted" && code !== "no-speech") {
        setMicError(`Voice dictation unavailable (${code}).`);
      }
    };
    rec.onend = () => setListening(false);
    recognitionRef.current = rec;
    try {
      rec.start();
      setListening(true);
    } catch {
      setListening(false);
      setMicError("Could not start microphone dictation.");
    }
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    const cleaned = text.trim();
    if (!cleaned || submitting) return;
    setSubmitting(true);
    try {
      await onSubmitNote(cleaned);
      setText("");
    } finally {
      setSubmitting(false);
    }
  };

  const handleChipTap = (preset: QuickNotePreset) => {
    setText((prev) => (prev ? `${prev.trim()} ${preset.content}` : preset.content));
  };

  const handleCreatePreset = async (e: Event) => {
    e.preventDefault();
    if (!newLabel.trim() || !newContent.trim()) return;
    try {
      await api("POST", "/api/quick-notes", {
        label: newLabel.trim(),
        content: newContent.trim(),
      });
      setNewLabel("");
      setNewContent("");
      setAddingPreset(false);
      await loadPresets();
    } catch {
      // Offline — keep form open
    }
  };

  const handleDeletePreset = async (id: string, e: Event) => {
    e.stopPropagation();
    try {
      await api("DELETE", `/api/quick-notes/${id}`);
      setPresets((prev) => prev.filter((p) => p.id !== id));
    } catch {
      // Ignore offline
    }
  };

  return (
    <div class="voice-note-box">
      <form class="voice-note-form" onSubmit={handleSubmit}>
        <textarea
          rows={compact ? 2 : 3}
          value={text}
          onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
          placeholder={placeholder}
          class="voice-note-textarea"
        />
        <div class="voice-note-actions">
          {speechSupported.current && (
            <button
              type="button"
              class={`btn btn-sm voice-mic-btn${listening ? " is-listening" : ""}`}
              onClick={toggleVoice}
              title={listening ? "Stop voice dictation" : "Dictate note by voice"}
            >
              {listening ? <MicOff size={15} /> : <Mic size={15} />}
              <span>{listening ? "Listening..." : "Voice"}</span>
            </button>
          )}
          <button type="submit" class="btn btn-primary btn-sm" disabled={!text.trim() || submitting}>
            <Send size={14} />
            <span>{submitting ? "Saving..." : "Save Note"}</span>
          </button>
        </div>
      </form>
      {micError && (
        <p class="voice-mic-error" role="alert">
          {micError}
        </p>
      )}

      {/* 1-tap diagnostic quick-note chips */}
      <div class="quick-notes-strip">
        {presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            class="quick-note-chip"
            onClick={() => handleChipTap(preset)}
            title={preset.content}
          >
            <span>{preset.label}</span>
            {navigator.onLine && (
              <span
                class="quick-note-del"
                role="button"
                aria-label={`Remove preset ${preset.label}`}
                onClick={(e) => void handleDeletePreset(preset.id, e)}
              >
                <X size={11} />
              </span>
            )}
          </button>
        ))}
        {navigator.onLine && (
          <button
            type="button"
            class="quick-note-chip quick-note-add"
            onClick={() => setAddingPreset((v) => !v)}
          >
            <Plus size={12} /> Preset
          </button>
        )}
      </div>

      {addingPreset && (
        <form class="quick-note-creator" onSubmit={handleCreatePreset}>
          <input
            type="text"
            placeholder="Chip label (e.g. Capacitor bad)"
            value={newLabel}
            onInput={(e) => setNewLabel((e.target as HTMLInputElement).value)}
            maxLength={60}
            required
          />
          <input
            type="text"
            placeholder="Full diagnostic note text..."
            value={newContent}
            onInput={(e) => setNewContent((e.target as HTMLInputElement).value)}
            maxLength={500}
            required
          />
          <button type="submit" class="btn btn-primary btn-sm">Add</button>
          <button type="button" class="btn btn-sm" onClick={() => setAddingPreset(false)}>Cancel</button>
        </form>
      )}
    </div>
  );
}
