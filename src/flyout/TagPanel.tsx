import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "../i18n";
import { api, type Tag, type TagFilter } from "../lib/api";
import { errorText } from "../lib/errors";
import { isComposingKey } from "../lib/keyboard";
import { uiZoom } from "../lib/theme";
import { WindowControlIcon } from "../lib/WindowControlIcon";
import styles from "./TagPanel.module.css";

const WIDTH = 284;
const MIN_HEIGHT = 240;
const MAX_HEIGHT = 480;
export const TAG_COLORS = ["#2563eb", "#059669", "#d97706", "#7c3aed", "#e11d48", "#475569"] as const;

export default function TagPanel({ themeVersion }: { themeVersion: number }) {
  const t = useT();
  const [tags, setTags] = useState<Tag[]>([]);
  const [filter, setFilter] = useState<TagFilter>({ tagIds: [], untaggedOnly: false });
  const [loaded, setLoaded] = useState(false);
  const [search, setSearch] = useState("");
  const [newName, setNewName] = useState("");
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editName, setEditName] = useState("");
  const [editColor, setEditColor] = useState<string>(TAG_COLORS[0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);
  const tagsReqRef = useRef(0);

  const loadTags = useCallback(async () => {
    const req = ++tagsReqRef.current;
    try {
      const list = await api.tagsList();
      if (req === tagsReqRef.current) setTags(list);
    } catch (e) {
      if (req === tagsReqRef.current) setError(errorText(e));
    }
  }, []);

  const closePanel = useCallback(() => {
    void api.tagPanelClose().catch((e) => {
      setError(errorText(e));
    });
  }, []);

  useEffect(() => {
    let disposed = false;
    let receivedLiveFilter = false;
    const subs = [
      listen("tags://changed", () => { if (!disposed) void loadTags(); }),
      listen<TagFilter>("tagpanel://filter", (event) => {
        if (disposed || !event.payload) return;
        receivedLiveFilter = true;
        setFilter(event.payload);
      }),
    ];

    const subscribeAndLoad = async () => {
      try {
        await Promise.all(subs);
      } catch (e) {
        if (!disposed) setError(errorText(e));
      }
      if (disposed) return;

      const tagsReq = ++tagsReqRef.current;
      const [tagsRes, filterRes] = await Promise.allSettled([api.tagsList(), api.tagPanelGetFilter()]);
      if (disposed) return;

      if (tagsRes.status === "fulfilled") {
        if (tagsReq === tagsReqRef.current) setTags(tagsRes.value);
      } else {
        setError(errorText(tagsRes.reason));
      }

      if (filterRes.status === "fulfilled") {
        if (!receivedLiveFilter) setFilter(filterRes.value);
      } else if (tagsRes.status === "fulfilled") {
        setError(errorText(filterRes.reason));
      }

      setLoaded(true);
    };
    void subscribeAndLoad();

    const onFocus = () => {
      if (!disposed) void loadTags();
    };
    window.addEventListener("focus", onFocus);

    return () => {
      disposed = true;
      window.removeEventListener("focus", onFocus);
      subs.forEach((p) => p.then((off) => off()).catch(() => {}));
    };
  }, [loadTags]);

  const lastFitRef = useRef<string>("");

  useLayoutEffect(() => {
    if (!loaded) return;
    const zoom = uiZoom();
    const rowCount = Math.max(tags.length, 2);
    const width = Math.round(WIDTH * zoom);
    const height = Math.round(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, 168 + rowCount * 36)) * zoom);
    const key = `${width}x${height}`;
    if (lastFitRef.current === key) return;
    lastFitRef.current = key;
    void api.tagPanelFit(width, height).catch(() => {});
  }, [loaded, tags.length, themeVersion]);

  useEffect(() => {
    if (editingId !== null) editInputRef.current?.focus();
  }, [editingId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (editingId !== null) setEditingId(null);
        else if (search) setSearch("");
        else closePanel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editingId, search, closePanel]);

  const applyFilter = async (next: TagFilter) => {
    setFilter(next);
    try {
      const settled = await api.tagPanelSetFilter(next);
      setFilter(settled);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const toggleUntagged = () => {
    const nextUntagged = !filter.untaggedOnly;
    void applyFilter({ tagIds: [], untaggedOnly: nextUntagged });
  };

  const toggleTagCheck = (id: number) => {
    const exists = filter.tagIds.includes(id);
    const nextIds = exists ? filter.tagIds.filter((x) => x !== id) : [...filter.tagIds, id];
    void applyFilter({ tagIds: nextIds, untaggedOnly: false });
  };

  const clearAll = () => {
    void applyFilter({ tagIds: [], untaggedOnly: false });
  };

  const createTag = async (raw?: string) => {
    const trimmed = (raw ?? newName).trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      const color = TAG_COLORS[tags.length % TAG_COLORS.length];
      await api.tagCreate(trimmed, color);
      if (raw === undefined) setNewName("");
      else setSearch("");
      await loadTags();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (tag: Tag) => {
    setEditingId(tag.id);
    setEditName(tag.name);
    setEditColor(tag.color);
    setError(null);
  };

  const commitEdit = async (id: number) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.tagUpdate(id, { name: editName, color: editColor });
      setEditingId(null);
      await loadTags();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const removeTag = async (id: number) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.tagDelete(id);
      if (editingId === id) setEditingId(null);
      await loadTags();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const visibleTags = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? tags.filter((tag) => tag.name.toLowerCase().includes(q)) : tags;
  }, [tags, search]);

  const hasFilter = filter.untaggedOnly || filter.tagIds.length > 0;
  const trimmedSearch = search.trim();
  const canCreateFromSearch =
    trimmedSearch.length > 0 && !tags.some((tag) => tag.name.toLowerCase() === trimmedSearch.toLowerCase());

  return (
    <div ref={rootRef} className={styles.panel} data-tag-panel="">
      <div className={styles.searchBar}>
        <label className={styles.searchBox}>
          <span aria-hidden="true">🔍</span>
          <input
            ref={searchRef}
            autoFocus
            type="text"
            value={search}
            placeholder={t("tags.search")}
            aria-label={t("tags.search")}
            onChange={(e) => setSearch(e.target.value)}
            spellCheck={false}
          />
        </label>
        <button
          type="button"
          className={styles.closeBtn}
          title={t("flyout.close")}
          aria-label={t("flyout.close")}
          onClick={closePanel}
        >
          <WindowControlIcon kind="close" />
        </button>
      </div>

      <div className={styles.subBar}>
        <button
          type="button"
          role="switch"
          aria-checked={filter.untaggedOnly}
          className={`${styles.switchBtn} ${filter.untaggedOnly ? styles.switchOn : ""}`}
          onClick={toggleUntagged}
        >
          <span className={styles.switchTrack} aria-hidden="true"><span /></span>
          <span>{t("tags.untaggedOnly")}</span>
        </button>
        <button
          type="button"
          className={styles.clearBtn}
          disabled={!hasFilter}
          onClick={clearAll}
        >
          {t("tags.showAll")}
        </button>
      </div>

      <div className={styles.list} role="group" aria-label={t("tags.label")}>
        {tags.length === 0 ? (
          <div className={styles.empty}>{t("tags.empty")}</div>
        ) : visibleTags.length === 0 ? (
          <div className={styles.empty}>
            <div>{t("common.noResults")}</div>
            {canCreateFromSearch && (
              <button
                type="button"
                className={styles.quickCreate}
                disabled={busy}
                onClick={() => void createTag(trimmedSearch)}
              >
                {t("tags.createInline", { name: trimmedSearch })}
              </button>
            )}
          </div>
        ) : (
          visibleTags.map((tag) => {
            if (editingId === tag.id) {
              return (
                <div key={tag.id} className={styles.editRow}>
                  <button
                    type="button"
                    className={styles.colorCycle}
                    style={{ background: editColor }}
                    title={t("tags.cycleColor")}
                    aria-label={t("tags.cycleColor")}
                    onClick={() => {
                      const idx = TAG_COLORS.indexOf(editColor as (typeof TAG_COLORS)[number]);
                      setEditColor(TAG_COLORS[(idx + 1) % TAG_COLORS.length]);
                    }}
                  />
                  <input
                    ref={editInputRef}
                    value={editName}
                    maxLength={40}
                    aria-label={t("tags.rename")}
                    onChange={(e) => setEditName(e.target.value)}
                    onKeyDown={(e) => {
                      if (isComposingKey(e.nativeEvent)) return;
                      if (e.key === "Enter") { e.preventDefault(); void commitEdit(tag.id); }
                    }}
                  />
                  <button type="button" className={`${styles.editBtn} ${styles.editBtnSave}`} disabled={busy} onClick={() => void commitEdit(tag.id)}>
                    {t("tags.save")}
                  </button>
                  <button type="button" className={`${styles.editBtn} ${styles.editBtnDelete}`} disabled={busy} onClick={() => void removeTag(tag.id)}>
                    {t("common.delete")}
                  </button>
                </div>
              );
            }
            const checked = !filter.untaggedOnly && filter.tagIds.includes(tag.id);
            return (
              <div
                key={tag.id}
                className={`${styles.row} ${checked ? styles.rowOn : ""} ${filter.untaggedOnly ? styles.rowDim : ""}`}
              >
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  className={styles.rowCheckBtn}
                  onClick={() => toggleTagCheck(tag.id)}
                >
                  <span className={`${styles.checkbox} ${checked ? styles.checkboxOn : ""}`} aria-hidden="true">
                    {checked ? "✓" : ""}
                  </span>
                  <span className={styles.dot} style={{ background: tag.color }} aria-hidden="true" />
                  <span className={styles.name}>{tag.name}</span>
                  <span className={styles.count}>{tag.clipCount}</span>
                </button>
                <button
                  type="button"
                  className={styles.editTrigger}
                  title={t("tags.edit")}
                  aria-label={`${tag.name} ${t("tags.edit")}`}
                  onClick={() => startEdit(tag)}
                >
                  ⋯
                </button>
              </div>
            );
          })
        )}
      </div>

      {error && <div className={styles.error} role="alert">{error}</div>}

      <div className={styles.foot}>
        <input
          type="text"
          value={newName}
          maxLength={40}
          placeholder={t("tags.newPlaceholder")}
          aria-label={t("tags.newPlaceholder")}
          onChange={(e) => { setError(null); setNewName(e.target.value); }}
          onKeyDown={(e) => {
            if (isComposingKey(e.nativeEvent)) return;
            if (e.key === "Enter") { e.preventDefault(); void createTag(); }
          }}
        />
        <button type="button" disabled={busy || !newName.trim()} onClick={() => void createTag()}>
          {t("common.add")}
        </button>
      </div>
    </div>
  );
}
