import { useMemo } from "preact/hooks";
import { Tag as TagIcon, X } from "lucide-preact";
import { useApp } from "../context";
import type { EntityType, TagMatchMode } from "../types";

export interface TagFilterBarProps {
  entityType: EntityType;
  selectedTagIds: string[];
  onChangeSelectedTagIds: (ids: string[]) => void;
  matchMode: TagMatchMode;
  onChangeMatchMode: (mode: TagMatchMode) => void;
  compact?: boolean;
}

export function TagFilterBar({
  entityType,
  selectedTagIds,
  onChangeSelectedTagIds,
  matchMode,
  onChangeMatchMode,
  compact = false,
}: TagFilterBarProps) {
  const { getAllowedTags } = useApp();
  const tags = useMemo(() => getAllowedTags(entityType), [getAllowedTags, entityType]);

  if (tags.length === 0) return null;

  const selectedSet = new Set(selectedTagIds);

  const toggleTag = (tagId: string) => {
    if (selectedSet.has(tagId)) {
      onChangeSelectedTagIds(selectedTagIds.filter((id) => id !== tagId));
    } else {
      onChangeSelectedTagIds([...selectedTagIds, tagId]);
    }
  };

  return (
    <div class={`tag-filter-bar${compact ? " is-compact" : ""}`} role="region" aria-label="Filter by tags">
      <span class="tag-filter-prefix">
        <TagIcon size={13} />
        <span>Tags</span>
      </span>

      <div class="tag-filter-chips">
        {tags.map((tag) => {
          const active = selectedSet.has(tag.id);
          return (
            <button
              key={tag.id}
              type="button"
              aria-pressed={active}
              class={`tag-filter-chip${active ? " is-active" : ""}`}
              style={{ "--tag-color": tag.color } as Record<string, string>}
              onClick={() => toggleTag(tag.id)}
            >
              <span class="entity-tag-dot" />
              <span>{tag.name}</span>
            </button>
          );
        })}
      </div>

      {selectedTagIds.length > 1 && (
        <div class="tag-match-toggle" role="group" aria-label="Tag match mode">
          <button
            type="button"
            class={`tag-match-btn${matchMode === "any" ? " active" : ""}`}
            onClick={() => onChangeMatchMode("any")}
            title="Match records having any of the selected tags (OR)"
          >
            Any
          </button>
          <button
            type="button"
            class={`tag-match-btn${matchMode === "all" ? " active" : ""}`}
            onClick={() => onChangeMatchMode("all")}
            title="Match records having all selected tags (AND)"
          >
            All
          </button>
        </div>
      )}

      {selectedTagIds.length > 0 && (
        <button
          type="button"
          class="tag-filter-clear"
          onClick={() => onChangeSelectedTagIds([])}
        >
          <X size={12} /> Clear
        </button>
      )}
    </div>
  );
}
