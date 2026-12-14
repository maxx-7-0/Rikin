import { useMemo, useState } from "preact/hooks";
import { Plus, Tag as TagIcon, X } from "lucide-preact";
import { useApp } from "../context";
import type { EntityTagBadge, EntityType } from "../types";

export interface EntityTagsPickerProps {
  entityType: EntityType;
  /** Pass entityId for saved records (persists via API/offline outbox). Omit for unsaved create forms. */
  entityId?: string | null;
  /** Assigned tags on a saved record, OR current tag badges when using controlled mode. */
  tags?: EntityTagBadge[];
  /** Controlled mode for unsaved create forms (e.g., Rapid Intake, New Job/Customer/Equipment/Inventory). */
  selectedTagIds?: string[];
  onChangeTagIds?: (nextIds: string[]) => void;
  /** Callback when tags change on a saved record (e.g., equipment or local detail state). */
  onTagsUpdated?: (nextTags: EntityTagBadge[]) => void;
  /** Optional label above picker; pass null to hide label. */
  label?: string | null;
  /** Compact inline style for rows/headers. */
  compact?: boolean;
  /** Force read-only rendering regardless of user permissions. */
  readOnly?: boolean;
}

export function EntityTagsPicker({
  entityType,
  entityId,
  tags,
  selectedTagIds,
  onChangeTagIds,
  onTagsUpdated,
  label = "Tags",
  compact = false,
  readOnly = false,
}: EntityTagsPickerProps) {
  const { hasPermission, getAllowedTags, assignEntityTag, removeEntityTag, setError } = useApp();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [busyTagId, setBusyTagId] = useState<string | null>(null);

  const canAssign = !readOnly && hasPermission("action.tags.assign");
  const allowedTags = useMemo(() => getAllowedTags(entityType), [getAllowedTags, entityType]);

  const isControlledCreate = !entityId && typeof onChangeTagIds === "function";

  const currentTags: EntityTagBadge[] = useMemo(() => {
    if (isControlledCreate) {
      const idSet = new Set(selectedTagIds || []);
      return allowedTags
        .filter((t) => idSet.has(t.id))
        .map((t) => ({ id: t.id, name: t.name, color: t.color }));
    }
    return tags || [];
  }, [isControlledCreate, selectedTagIds, allowedTags, tags]);

  const assignedIdSet = useMemo(() => new Set(currentTags.map((t) => t.id)), [currentTags]);

  const availableToAdd = useMemo(() => {
    const q = search.trim().toLowerCase();
    return allowedTags.filter((t) => {
      if (assignedIdSet.has(t.id)) return false;
      if (!q) return true;
      return t.name.toLowerCase().includes(q);
    });
  }, [allowedTags, assignedIdSet, search]);

  const handleAssign = async (tag: EntityTagBadge) => {
    if (!canAssign) return;
    if (isControlledCreate) {
      const nextIds = Array.from(new Set([...(selectedTagIds || []), tag.id]));
      onChangeTagIds!(nextIds);
      setSearch("");
      setOpen(false);
      return;
    }
    if (!entityId) return;
    setBusyTagId(tag.id);
    try {
      const res = await assignEntityTag(entityType, entityId, tag);
      if (onTagsUpdated) {
        if (res.offlineQueued) {
          onTagsUpdated([...currentTags, tag]);
        } else {
          onTagsUpdated(res.tags);
        }
      }
      setSearch("");
      setOpen(false);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyTagId(null);
    }
  };

  const handleRemove = async (tagId: string) => {
    if (!canAssign) return;
    if (isControlledCreate) {
      onChangeTagIds!((selectedTagIds || []).filter((id) => id !== tagId));
      return;
    }
    if (!entityId) return;
    setBusyTagId(tagId);
    try {
      const res = await removeEntityTag(entityType, entityId, tagId);
      if (onTagsUpdated) {
        if (res.offlineQueued || !res.tags) {
          onTagsUpdated(currentTags.filter((t) => t.id !== tagId));
        } else {
          onTagsUpdated(res.tags);
        }
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusyTagId(null);
    }
  };

  // If read-only (or user lacks action.tags.assign) and there are no tags, keep compact UI clean
  if (!canAssign && currentTags.length === 0 && compact) {
    return null;
  }

  return (
    <div class={`entity-tags-picker${compact ? " is-compact" : ""}`}>
      {label !== null && (
        <div class="entity-tags-label">
          <TagIcon size={13} />
          <span>{label}</span>
        </div>
      )}

      <div class="entity-tags-row">
        {currentTags.map((tag) => (
          <span
            key={tag.id}
            class="entity-tag-chip"
            style={{ "--tag-color": tag.color } as Record<string, string>}
          >
            <span class="entity-tag-dot" />
            <span>{tag.name}</span>
            {canAssign && (
              <button
                type="button"
                class="entity-tag-remove"
                aria-label={`Remove tag ${tag.name}`}
                disabled={busyTagId === tag.id}
                onClick={(e) => {
                  e.stopPropagation();
                  void handleRemove(tag.id);
                }}
              >
                <X size={11} />
              </button>
            )}
          </span>
        ))}

        {currentTags.length === 0 && !canAssign && (
          <span class="text-muted" style={{ fontSize: "12px" }}>No tags</span>
        )}

        {canAssign && allowedTags.length > 0 && (
          <div class="entity-tag-dropdown-wrap">
            <button
              type="button"
              class="entity-tag-add-btn"
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
            >
              <Plus size={12} /> Add Tag
            </button>

            {open && (
              <div class="entity-tag-menu" onClick={(e) => e.stopPropagation()}>
                <input
                  type="text"
                  class="entity-tag-search"
                  placeholder="Filter Admin tags..."
                  value={search}
                  autoFocus
                  onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setOpen(false);
                  }}
                />
                <div class="entity-tag-menu-list">
                  {availableToAdd.length === 0 ? (
                    <div class="entity-tag-empty">
                      {allowedTags.length === currentTags.length
                        ? "All available tags assigned"
                        : "No matching Admin tags"}
                    </div>
                  ) : (
                    availableToAdd.map((tag) => (
                      <button
                        key={tag.id}
                        type="button"
                        class="entity-tag-option"
                        disabled={busyTagId === tag.id}
                        onClick={() => void handleAssign({ id: tag.id, name: tag.name, color: tag.color })}
                      >
                        <span
                          class="entity-tag-option-dot"
                          style={{ backgroundColor: tag.color }}
                        />
                        <span>{tag.name}</span>
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/** Lightweight read-only tag chip row for table rows, kanban cards, and dispatch cards. */
export function EntityTagBadges({
  tags,
  maxVisible = 3,
}: {
  tags?: EntityTagBadge[];
  maxVisible?: number;
}) {
  if (!tags || tags.length === 0) return null;
  const shown = tags.slice(0, maxVisible);
  const extra = tags.length - shown.length;
  return (
    <span class="entity-tag-badges-inline">
      {shown.map((tag) => (
        <span
          key={tag.id}
          class="entity-tag-chip is-mini"
          style={{ "--tag-color": tag.color } as Record<string, string>}
        >
          <span class="entity-tag-dot" />
          <span>{tag.name}</span>
        </span>
      ))}
      {extra > 0 && <span class="entity-tag-overflow mono-num">+{extra}</span>}
    </span>
  );
}
