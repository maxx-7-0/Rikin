import { useCallback, useEffect, useState } from "preact/hooks";
import { MessageSquarePlus, Trash2 } from "lucide-preact";
import { api } from "../../api";
import type { QuickNotePreset } from "../../types";
import { ConfirmDeleteModal } from "../confirm-delete-modal";

export function QuickNotePresetsCard({
  onSavedBanner,
  onError,
}: {
  onSavedBanner: (msg: string | null) => void;
  onError: (msg: string) => void;
}) {
  const [presets, setPresets] = useState<QuickNotePreset[]>([]);
  const [loadingPresets, setLoadingPresets] = useState(true);
  const [newLabel, setNewLabel] = useState("");
  const [newContent, setNewContent] = useState("");
  const [addingPreset, setAddingPreset] = useState(false);
  const [pendingDeletePreset, setPendingDeletePreset] = useState<QuickNotePreset | null>(null);
  const [deletingPreset, setDeletingPreset] = useState(false);

  const loadPresets = useCallback(async () => {
    setLoadingPresets(true);
    try {
      const notesRes = await api<{ presets: QuickNotePreset[] }>("GET", "/api/quick-notes");
      setPresets(notesRes.presets || []);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setLoadingPresets(false);
    }
  }, [onError]);

  useEffect(() => {
    void loadPresets();
  }, [loadPresets]);

  const handleAddPreset = async (e: Event) => {
    e.preventDefault();
    if (!newLabel.trim() || !newContent.trim() || addingPreset) return;
    setAddingPreset(true);
    try {
      const created = await api<QuickNotePreset>("POST", "/api/quick-notes", {
        label: newLabel.trim(),
        content: newContent.trim(),
      });
      setPresets((prev) => [...prev, created]);
      setNewLabel("");
      setNewContent("");
      onSavedBanner("Added field quick-note preset.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setAddingPreset(false);
    }
  };

  const handleConfirmDeletePreset = async () => {
    if (!pendingDeletePreset) return;
    setDeletingPreset(true);
    try {
      await api("DELETE", `/api/quick-notes/${pendingDeletePreset.id}`);
      setPresets((prev) => prev.filter((p) => p.id !== pendingDeletePreset.id));
      setPendingDeletePreset(null);
      onSavedBanner("Removed field quick-note preset.");
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setDeletingPreset(false);
    }
  };

  return (
    <section class="settings-card settings-card-full">
      <div class="settings-card-head">
        <MessageSquarePlus size={18} />
        <div>
          <h2>Field Quick-Note Presets</h2>
          <p class="text-muted">One-tap diagnostic chips shown in the Field HUD and Job Detail notes.</p>
        </div>
      </div>

      <form class="settings-preset-form" onSubmit={(e) => void handleAddPreset(e)}>
        <input
          type="text"
          placeholder="Chip label (e.g. Coil cleaned)"
          value={newLabel}
          onInput={(e) => setNewLabel((e.target as HTMLInputElement).value)}
          maxLength={60}
        />
        <input
          type="text"
          placeholder="Full note inserted on tap..."
          value={newContent}
          onInput={(e) => setNewContent((e.target as HTMLInputElement).value)}
          maxLength={500}
        />
        <button
          type="submit"
          class="btn btn-sm btn-primary"
          disabled={addingPreset || !newLabel.trim() || !newContent.trim()}
        >
          Add Chip
        </button>
      </form>

      {loadingPresets ? (
        <div class="text-muted" style={{ fontSize: "13px" }}>Loading quick-note presets...</div>
      ) : presets.length === 0 ? (
        <div class="text-muted" style={{ fontSize: "13px" }}>No quick-note presets yet. Add your first chip above.</div>
      ) : (
        <div class="settings-preset-list">
          {presets.map((preset) => (
            <div key={preset.id} class="settings-preset-row">
              <div>
                <strong>{preset.label}</strong>
                <div class="text-muted">{preset.content}</div>
              </div>
              <button
                type="button"
                class="btn-icon danger"
                aria-label={`Delete ${preset.label}`}
                onClick={() => setPendingDeletePreset(preset)}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      {pendingDeletePreset && (
        <ConfirmDeleteModal
          title="Remove Quick-Note Preset"
          itemName={pendingDeletePreset.label}
          description="Technicians will no longer see this one-tap quick-note chip in the Field HUD or Job Detail."
          confirmLabel="Remove"
          countdownSeconds={3}
          busy={deletingPreset}
          onConfirm={handleConfirmDeletePreset}
          onCancel={() => !deletingPreset && setPendingDeletePreset(null)}
        />
      )}
    </section>
  );
}
