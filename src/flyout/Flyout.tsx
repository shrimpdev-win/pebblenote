import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT, type Key } from "../i18n";
import { api, blobUrl, settingsApi, type AppSettings, type Clip, type ClipStats, type ClipboardTabDisplay, type Tab, type Tag, type TagFilter } from "../lib/api";
import { isComposingKey } from "../lib/keyboard";
import { LatestOnly } from "../lib/latestOnly";
import { usePagedList } from "../lib/usePagedList";
import { useSelection } from "../lib/useSelection";
import { SelectionBar } from "../lib/SelectionBar";
import { uiZoom } from "../lib/theme";
import { WindowControlIcon } from "../lib/WindowControlIcon";
import { ClipCard } from "./ClipCard";
import { ClipDetailModal } from "./ClipDetailModal";
import { ClipTagPopover } from "./ClipTagPopover";
import { TAG_COLORS } from "./TagPanel";
import { UpdateNotice } from "./UpdateNotice";
import { ContextMenu, clipMenu, type MenuEntry } from "./ContextMenu";
import styles from "./Flyout.module.css";
import { errorText } from "../lib/errors";
import { hasExcludedApp, validateSourceExe } from "../lib/exclusions";
import { IconLabel } from "../lib/IconLabel";
import { acceleratorLabels } from "../lib/shortcutLabels";

const TABS: { id: Tab; label: Key }[] = [
  { id: "all", label: "flyout.tab.all" },
  { id: "text", label: "flyout.tab.text" },
  { id: "image", label: "flyout.tab.image" },
  { id: "link", label: "flyout.tab.link" },
];
const TOAST_MS = 1600;
/** Failures stay long enough to read (PRD-0.2 D-09); a click dismisses them. */
const ERROR_TOAST_MS = 5000;
/** A deleted clip can be restored this long before the deletion is written (PRD-0.2 D-03). */
const UNDO_MS = 5000;
const IMAGE_HOVER_MS = 225;
/** Allow enough time to read the manual-paste instructions. */
const FALLBACK_TOAST_MS = 2600;
/** Allow enough time to read app-exclusion confirmation and retention note. */
const EXCLUDE_TOAST_MS = 4500;
const EMPTY_CLIPS: Clip[] = [];
/** Tells a deleted row from a later one: SQLite gives the highest deleted id to the next new clip. */
const rowKey = (clip: Clip) => `${clip.id}:${clip.createdAt}`;
const RESIZE_DIRECTIONS = ["North", "NorthEast", "East", "SouthEast", "South", "SouthWest", "West", "NorthWest"] as const;
const emptyPinnedFilters = (): Record<Tab, boolean> => ({ all: false, text: false, image: false, link: false });
const EMPTY_TAG_FILTER: TagFilter = { tagIds: [], untaggedOnly: false };

const hasImage = (c: Clip | undefined) => !!c?.blobHash && (c.kind === "image" || c.kind === "files");

interface HoverImage {
  id: number;
  src: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

function TabIcon({ tab }: { tab: Tab }) {
  return <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    {tab === "all" && <><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></>}
    {tab === "text" && <path d="M4 6V3h16v3M12 3v18M8 21h8" />}
    {tab === "image" && <><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8" cy="8" r="1.5" /><path d="m3 17 5-5 4 4 4-6 5 7" /></>}
    {tab === "link" && <><path d="m10 13 4-4M8 16l-2 2a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0" transform="translate(2 0)" /><path d="m14 8 2-2a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0" transform="translate(-2 0)" /></>}
  </svg>;
}

export default function Flyout() {
  const t = useT();
  const [query, setQuery] = useState("");
  // Searches start at once; while one runs, only the newest input waits (PRD-0.2 B-06).
  const searchGate = useRef<LatestOnly | null>(null);
  searchGate.current ??= new LatestOnly();
  const [nativeVisible, setNativeVisible] = useState(false);
  const nativeVisibleRef = useRef(false);
  const dataDirty = useRef(true);
  const statsGeneration = useRef(0);
  const [shownReset, setShownReset] = useState(0);
  const [tab, setTab] = useState<Tab>("all");
  const [tabDisplay, setTabDisplay] = useState<ClipboardTabDisplay>("text");
  const excludedAppsRef = useRef<string[] | null>(null);
  const excludedGeneration = useRef(0);
  const excludeBusyRef = useRef(false);
  const [pinnedFilters, setPinnedFilters] = useState(emptyPinnedFilters);
  const pinnedOnly = pinnedFilters[tab];
  const pinnedOnlyRef = useRef(pinnedOnly);
  pinnedOnlyRef.current = pinnedOnly;
  const [tags, setTags] = useState<Tag[]>([]);
  const [tagFilter, setTagFilter] = useState<TagFilter>(EMPTY_TAG_FILTER);
  const [tagPanelOpen, setTagPanelOpen] = useState(false);
  const [bulkPanelOpen, setBulkPanelOpen] = useState(false);
  const [tagPopover, setTagPopover] = useState<{ x: number; y: number; clipIds: number[] } | null>(null);
  const tagMap = useMemo(() => new Map(tags.map((tag) => [tag.id, tag])), [tags]);
  const tagFilterActive = tagFilter.untaggedOnly || tagFilter.tagIds.length > 0;
  const list = usePagedList(
    JSON.stringify([query, tab, pinnedOnly, tagFilter.untaggedOnly, tagFilter.tagIds, shownReset]),
    (offset, limit) => searchGate.current!.run(() => api.clipsPage(query, tab, offset, limit, pinnedOnly, tagFilter)),
    nativeVisible,
  );
  // Clips deleted within the last few seconds stay in the database until the undo window ends.
  const [pendingDelete, setPendingDelete] = useState<{ ids: number[]; keys: string[]; timer: number } | null>(null);
  const pendingDeleteRef = useRef(pendingDelete);
  pendingDeleteRef.current = pendingDelete;
  // Keep a deleted row (by `rowKey`) hidden until both the write and the refreshed list agree.
  // Clearing the undo state alone used to bring the row back during slow IPC.
  const [deletions, setDeletions] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  useEffect(() => {
    if (list.loading || list.error || deletions.size === 0) return;
    const visibleKeys = new Set(list.items.map(rowKey));
    setDeletions((previous) => {
      const next = new Map(previous);
      for (const [key, committed] of next) if (committed && !visibleKeys.has(key)) next.delete(key);
      return next.size === previous.size ? previous : next;
    });
  }, [list.items, list.loading, list.error, deletions]);
  // Rows of a new search scope only: old results are never actionable under new input.
  const items = useMemo(
    () => pendingDelete || deletions.size
      ? list.items.filter((item) => !pendingDelete?.keys.includes(rowKey(item)) && !deletions.has(rowKey(item)))
      : list.items,
    [list.items, pendingDelete, deletions],
  );
  const loading = list.loading;
  const error = list.error;
  // The last settled rows stay on screen while the next search loads, so the list does not
  // blank and remount on every keystroke. They are inert and hidden from assistive tech.
  const settledRows = useRef<Clip[]>(EMPTY_CLIPS);
  if (!loading && !error) settledRows.current = items;
  const staleRows = loading && items.length === 0 ? settledRows.current : EMPTY_CLIPS;
  const { nextOffset, controller } = list;
  const selection = useSelection(
    JSON.stringify([query, tab, pinnedOnly, tagFilter.untaggedOnly, tagFilter.tagIds, shownReset]),
    items.map((item) => item.id),
    !loading && !error,
  );
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const [bulkBusy, setBulkBusy] = useState(false);
  const bulkRunning = useRef(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const [stats, setStats] = useState<ClipStats | null>(null);
  const [flyoutShortcut, setFlyoutShortcut] = useState<string | null>(null);
  useEffect(() => {
    let disposed = false;
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      settingsApi.shortcuts()
        .then((list) => {
          if (disposed || request !== revision) return;
          const accelerator = list.find((entry) => entry.action === "flyout")?.accelerator;
          setFlyoutShortcut(accelerator ? acceleratorLabels(accelerator).join("+") : null);
        })
        .catch(() => { if (!disposed && request === revision) setFlyoutShortcut(null); });
    };
    refresh();
    // Settings can change this shortcut while the persistent flyout stays open.
    window.addEventListener("focus", refresh);
    return () => { disposed = true; window.removeEventListener("focus", refresh); };
  }, []);
  const [preview, setPreview] = useState<Clip | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  /** Pin controls whether the window stays above other windows, never whether it stays open. */
  const [pinned, setPinned] = useState(false);
  const pinnedRef = useRef<boolean | null>(null);
  const [pinBusy, setPinBusy] = useState(true);
  const pinBusyRef = useRef(true);

  const inputRef = useRef<HTMLInputElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previewRef = useRef<HTMLButtonElement>(null);

  const [hoverImage, setHoverImage] = useState<HoverImage | null>(null);
  const hoverCandidate = useRef<{ id: number; hash: string; x: number; y: number } | null>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const hoverLoader = useRef<HTMLImageElement | null>(null);
  const hoverBlocked = useRef(false);
  hoverBlocked.current = !!menu || !!preview || !!tagPopover || loading;
  const cancelImageHover = useCallback(() => {
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = undefined;
    hoverCandidate.current = null;
    if (hoverLoader.current) {
      hoverLoader.current.onload = null;
      hoverLoader.current.onerror = null;
      hoverLoader.current.removeAttribute("src");
      hoverLoader.current = null;
    }
    setHoverImage(null);
  }, []);
  const imageHover = useCallback((clip: Clip, event: React.PointerEvent<HTMLDivElement>) => {
    if (hoverBlocked.current || event.pointerType !== "mouse" || event.buttons ||
        !(event.target instanceof HTMLImageElement) || !hasImage(clip)) {
      cancelImageHover();
      return;
    }
    const hash = clip.blobHash!;
    const active = hoverCandidate.current;
    if (active?.id === clip.id && active.hash === hash) {
      // Track only in a ref before display. The popup stays anchored after opening,
      // so pointer motion never forces a card/list render or chases the cursor.
      active.x = event.clientX;
      active.y = event.clientY;
      return;
    }
    cancelImageHover();
    const candidate = { id: clip.id, hash, x: event.clientX, y: event.clientY };
    hoverCandidate.current = candidate;
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = undefined;
      if (hoverCandidate.current !== candidate || hoverBlocked.current) return;
      const image = new Image();
      hoverLoader.current = image;
      image.onload = () => {
        if (hoverCandidate.current !== candidate || hoverBlocked.current) return;
        if (!image.naturalWidth || !image.naturalHeight) { cancelImageHover(); return; }
        const zoom = uiZoom();
        const vw = window.innerWidth / zoom;
        const vh = window.innerHeight / zoom;
        const margin = 8;
        const maxWidth = Math.max(1, Math.min(360, vw - margin * 2) - 2);
        const maxHeight = Math.max(1, Math.min(300, vh - margin * 2) - 2);
        const scale = Math.min(1, maxWidth / image.naturalWidth, maxHeight / image.naturalHeight);
        const width = image.naturalWidth * scale + 2;
        const height = image.naturalHeight * scale + 2;
        const x = candidate.x / zoom;
        const y = candidate.y / zoom;
        const gap = 12 / zoom;
        const above = y - height - gap;
        const below = y + gap;
        const preferredTop = above >= margin ? above : below + height <= vh - margin ? below : above;
        const left = Math.max(margin, Math.min(x - width / 2, vw - width - margin));
        const top = Math.max(margin, Math.min(preferredTop, vh - height - margin));
        image.onload = null;
        image.onerror = null;
        hoverLoader.current = null;
        setHoverImage({ id: candidate.id, src: image.src, left, top, width, height });
      };
      image.onerror = cancelImageHover;
      // Use the existing preview endpoint; never fetch the full-resolution original.
      image.src = blobUrl("preview", hash);
    }, IMAGE_HOVER_MS);
  }, [cancelImageHover]);

  useEffect(cancelImageHover, [query, tab, pinnedOnly, tagFilter, menu, preview, tagPopover, items, cancelImageHover]);
  useEffect(() => {
    const visibilityChanged = () => { if (document.hidden) cancelImageHover(); };
    window.addEventListener("blur", cancelImageHover);
    window.addEventListener("resize", cancelImageHover);
    window.addEventListener("scroll", cancelImageHover, true);
    window.addEventListener("wheel", cancelImageHover, true);
    window.addEventListener("pointerdown", cancelImageHover, true);
    window.addEventListener("keydown", cancelImageHover, true);
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      cancelImageHover();
      window.removeEventListener("blur", cancelImageHover);
      window.removeEventListener("resize", cancelImageHover);
      window.removeEventListener("scroll", cancelImageHover, true);
      window.removeEventListener("wheel", cancelImageHover, true);
      window.removeEventListener("pointerdown", cancelImageHover, true);
      window.removeEventListener("keydown", cancelImageHover, true);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [cancelImageHover]);

  const toastTimer = useRef<number | undefined>(undefined);
  const applyPinned = useCallback((value: boolean) => {
    pinnedRef.current = value;
    setPinned(value);
  }, []);
  const showToast = useCallback((msg: string, ms = TOAST_MS) => {
    window.clearTimeout(toastTimer.current);
    setToast(msg);
    toastTimer.current = window.setTimeout(() => setToast(null), ms);
  }, []);
  useEffect(() => () => {
    window.clearTimeout(toastTimer.current);
  }, []);

  useEffect(() => {
    let disposed = false;
    let receivedChange = false;
    const apply = (settings: AppSettings) => {
      if (disposed) return;
      setTabDisplay(settings.clipboardTabDisplay === "icon" ? "icon" : "text");
      excludedAppsRef.current = settings.excludedApps;
    };
    const off = listen<AppSettings>("settings://changed", (event) => {
      cancelImageHover();
      receivedChange = true;
      excludedGeneration.current++;
      apply(event.payload);
    });
    void off.then(() => settingsApi.getAll()).then((settings) => {
      if (!receivedChange) apply(settings);
    }).catch(() => { /* Text labels remain usable if settings cannot be read. */ });
    return () => { disposed = true; void off.then((unlisten) => unlisten()).catch(() => {}); };
  }, [cancelImageHover]);

  /** Paste could not be delivered (no target / elevated target): the clip is on the clipboard and
   *  the flyout stays open so the user can continue working after reading the instructions. */
  const pasteFallback = useCallback(() => {
    showToast(t("flyout.toast.pasteFallback"), FALLBACK_TOAST_MS);
  }, [showToast, t]);

  useEffect(() => {
    let disposed = false;
    api.flyoutPinned().then((value) => { if (!disposed) applyPinned(value); })
      .catch((e) => { if (!disposed) showToast(errorText(e), ERROR_TOAST_MS); })
      .finally(() => {
        if (!disposed) { pinBusyRef.current = false; setPinBusy(false); }
      });
    return () => { disposed = true; };
  }, [applyPinned, showToast]);

  const togglePinned = useCallback(async () => {
    if (pinBusyRef.current) return;
    pinBusyRef.current = true;
    setPinBusy(true);
    try {
      const current = pinnedRef.current ?? await api.flyoutPinned();
      applyPinned(await api.flyoutSetPinned(!current));
    } catch (e) {
      showToast(errorText(e), ERROR_TOAST_MS);
    } finally {
      pinBusyRef.current = false;
      setPinBusy(false);
    }
    inputRef.current?.focus();
  }, [applyPinned, showToast]);

  /** Title row = window drag handle; double-click puts the flyout back in its default corner. */
  const onTitleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button, input")) return;
    e.preventDefault();
    if (e.detail === 2) api.flyoutResetPosition();
    else getCurrentWindow().startDragging();
  };

  const startResize = (e: React.PointerEvent, direction: typeof RESIZE_DIRECTIONS[number]) => {
    if (e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    e.stopPropagation();
    void getCurrentWindow().startResizeDragging(direction).catch((error) => showToast(errorText(error), ERROR_TOAST_MS));
  };

  const refreshTags = useCallback(() => {
    if (!nativeVisibleRef.current) return;
    api.tagsList().then((value) => {
      if (nativeVisibleRef.current && Array.isArray(value)) setTags(value);
    }).catch(() => { /* Keep existing tag list if unavailable. */ });
  }, []);

  const refreshStats = useCallback(() => {
    if (!nativeVisibleRef.current) { dataDirty.current = true; return; }
    const request = ++statsGeneration.current;
    api.clipsStats().then((value) => {
      if (nativeVisibleRef.current && request === statsGeneration.current) setStats(value);
    }).catch((error) => {
      if (nativeVisibleRef.current && request === statsGeneration.current) showToast(errorText(error), ERROR_TOAST_MS);
    });
    refreshTags();
  }, [showToast, refreshTags]);
  const reload = useCallback(() => {
    if (!nativeVisibleRef.current) { dataDirty.current = true; return; }
    dataDirty.current = false;
    void controller.refresh(undefined, selectedIdRef.current);
    refreshStats();
  }, [controller, refreshStats]);

  useEffect(() => {
    setSelectedId(null);
  }, [query, tab, pinnedOnly, tagFilter]);

  useEffect(() => {
    setSelectedId((id) => items.some((item) => item.id === id) ? id : items[0]?.id ?? null);
  }, [items]);

  // Live updates from the clipboard listener and flyout lifecycle.
  useEffect(() => {
    let disposed = false;
    let visibilityRevision = 0;
    let refreshTimer: number | undefined;
    const reloadSoon = () => {
      if (disposed) return;
      dataDirty.current = true;
      if (!nativeVisibleRef.current) return;
      if (refreshTimer !== undefined) return;
      refreshTimer = window.setTimeout(() => {
        refreshTimer = undefined;
        reload();
      }, 150);
    };
    const subs = [
      listen("clip://added", reloadSoon),
      listen("clip://updated", reloadSoon),
      listen("tags://changed", () => { if (!disposed) refreshTags(); }),
      listen<{ open: boolean }>("tagpanel://state", (event) => {
        if (!disposed) setTagPanelOpen(Boolean(event.payload?.open));
      }),
      listen<TagFilter>("tagpanel://filter", (event) => {
        if (!disposed && event.payload) {
          setTagFilter({
            tagIds: Array.isArray(event.payload.tagIds) ? event.payload.tagIds : [],
            untaggedOnly: Boolean(event.payload.untaggedOnly),
          });
        }
      }),
      listen<{ ids: number[] }>("clip://removed", (e) => {
        if (disposed) return;
        if (selectedIdRef.current !== null && e.payload.ids.includes(selectedIdRef.current)) {
          selectedIdRef.current = null;
          setSelectedId(null);
        }
        reloadSoon();
      }),
      listen("capture://paused", () => { if (!disposed) refreshStats(); }),
      listen("flyout://hidden", () => {
        if (disposed) return;
        visibilityRevision++;
        nativeVisibleRef.current = false;
        setNativeVisible(false);
        dataDirty.current = true;
        statsGeneration.current++;
        controller.cancel();
        window.clearTimeout(refreshTimer);
        refreshTimer = undefined;
        setTagPopover(null);
        setTagPanelOpen(false);
        setBulkPanelOpen(false);
        cancelImageHover();
      }),
      listen<{ reset?: boolean } | null>("flyout://shown", (event) => {
        if (disposed) return;
        visibilityRevision++;
        const wasVisible = nativeVisibleRef.current;
        nativeVisibleRef.current = true;
        setNativeVisible(true);
        window.clearTimeout(refreshTimer);
        refreshTimer = undefined;
        cancelImageHover();
        // Bringing an already-open panel forward must preserve the current task.
        if (event.payload?.reset === false) {
          if (wasVisible && dataDirty.current) reload();
          else if (!wasVisible) { dataDirty.current = false; refreshStats(); }
          return;
        }
        dataDirty.current = false;
        setQuery("");
        setTab("all");
        setPinnedFilters(emptyPinnedFilters());
        setTagFilter(EMPTY_TAG_FILTER);
        setTagPopover(null);
        setSelectedId(null);
        setPreview(null);
        setMenu(null);
        setShownReset((value) => value + 1);
        refreshStats();
        inputRef.current?.focus();
      }),
    ];
    // DOM visibility can disagree with the hidden native HWND. Subscribe first,
    // then ignore any initial getter response overtaken by a native lifecycle event.
    void Promise.all(subs).then(() => getCurrentWindow().isVisible()).then((visible) => {
      if (disposed || visibilityRevision !== 0) return;
      nativeVisibleRef.current = visible;
      setNativeVisible(visible);
      if (visible) { dataDirty.current = false; refreshStats(); }
    }).catch((error) => { if (!disposed && visibilityRevision === 0) showToast(errorText(error), ERROR_TOAST_MS); });
    return () => {
      disposed = true;
      statsGeneration.current++;
      window.clearTimeout(refreshTimer);
      subs.forEach((p) => p.then((off) => off()));
    };
  }, [reload, controller, showToast, cancelImageHover, refreshStats, refreshTags]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!nativeVisible || !el || loading || error || nextOffset === null) return;
    // Prefetch before the last row so keyboard navigation does not need to expose the sentinel.
    const io = new IntersectionObserver(
      (entries) => nativeVisibleRef.current && entries[0]?.isIntersecting && void controller.loadMore(),
      { root: listRef.current, rootMargin: "0px 0px 160px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [controller, loading, error, nextOffset, nativeVisible]);

  const current = items.find((item) => item.id === selectedId);
  const selected = items.findIndex((item) => item.id === selectedId);

  const selectCard = useCallback((index: number, event?: React.MouseEvent) => {
    const id = items[index]?.id;
    if (id !== undefined && event && event.button === 0 && !bulkRunning.current
      && (selectionRef.current.active || event.ctrlKey || event.metaKey || event.shiftKey)) {
      selectionRef.current.choose(id, event.shiftKey, event.ctrlKey || event.metaKey, selectedIdRef.current);
    }
    setSelectedId(items[index]?.id ?? null);
    listRef.current?.focus();
  }, [items]);

  useEffect(() => {
    if (!preview) return;
    const previous = document.activeElement as HTMLElement | null;
    previewRef.current?.focus();
    return () => { if (previous?.isConnected) previous.focus(); };
  }, [preview]);

  const paste = useCallback(async (clip: Clip | undefined) => {
    if (!clip) return;
    try {
      const delivered = await api.clipPaste(clip.id);
      if (!delivered) pasteFallback();
    } catch (e) {
      showToast(errorText(e), ERROR_TOAST_MS);
    }
  }, [showToast, pasteFallback]);

  const pastePlain = useCallback(async (clip: Clip | undefined) => {
    if (!clip) return;
    try {
      const delivered = await api.clipPastePlain(clip.id);
      if (!delivered) pasteFallback();
    } catch (e) {
      showToast(errorText(e), ERROR_TOAST_MS);
    }
  }, [showToast, pasteFallback]);

  const pasteAsFile = useCallback(async (clip: Clip) => {
    try {
      const delivered = await api.clipPasteAsFile(clip.id);
      if (!delivered) pasteFallback();
    } catch (e) {
      showToast(errorText(e), ERROR_TOAST_MS);
    }
  }, [showToast, pasteFallback]);

  const copy = useCallback(async (clip: Clip | undefined) => {
    if (!clip) return;
    try {
      await api.clipCopy(clip.id);
      showToast(t("flyout.toast.copied"));
    } catch (e) {
      showToast(errorText(e), ERROR_TOAST_MS);
    }
  }, [showToast, t]);

  const copyPath = useCallback(async (clip: Clip | undefined) => {
    if (clip?.kind !== "image" || !clip.blobHash) return;
    try {
      await api.clipCopyPath(clip.id);
      showToast(t("flyout.toast.pathCopied"));
    } catch (e) {
      showToast(t("flyout.toast.pathCopyFailed", { error: errorText(e) }), ERROR_TOAST_MS);
    }
  }, [showToast, t]);

  const copyImageText = useCallback(async (clip: Clip | undefined) => {
    if (!clip?.blobHash) return;
    try {
      await api.clipCopyImageText(clip.id);
      showToast(t("flyout.toast.imageTextCopied"));
    } catch (e) {
      showToast(errorText(e), ERROR_TOAST_MS);
    }
  }, [showToast, t]);

  const togglePin = useCallback(async (clip: Clip | undefined) => {
    if (!clip) return;
    const wasPinned = clip.pinned;
    try {
      await api.clipPin(clip.id, !wasPinned);
      // The selected row is known to leave this filter. Do not scan every remaining
      // page looking for its ID during the native clip://updated refresh.
      if (pinnedOnlyRef.current && wasPinned && selectedIdRef.current === clip.id) {
        selectedIdRef.current = null;
        setSelectedId(null);
      }
      showToast(wasPinned ? t("flyout.toast.unpinned") : t("flyout.toast.pinned"));
    } catch (e) { showToast(errorText(e), ERROR_TOAST_MS); }
  }, [showToast, t]);

  /** Writes a pending deletion now (undo window over, window hidden, or another delete). */
  const commitDelete = useCallback(() => {
    const pending = pendingDeleteRef.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pendingDeleteRef.current = null;
    setDeletions((previous) => {
      const next = new Map(previous);
      pending.keys.forEach((key) => next.set(key, false));
      return next;
    });
    setPendingDelete(null);
    api.clipDelete(pending.ids).then(() => {
      setDeletions((previous) => {
        const next = new Map(previous);
        pending.keys.forEach((key) => next.set(key, true));
        return next;
      });
    }).catch((e) => {
      setDeletions((previous) => {
        const next = new Map(previous);
        pending.keys.forEach((key) => next.delete(key));
        return next;
      });
      showToast(errorText(e), ERROR_TOAST_MS);
    });
  }, [showToast]);

  const removeClips = useCallback((clips: Clip[]) => {
    if (!clips.length) return;
    commitDelete();
    // The clip disappears at once but is deleted only after the undo window; if the app quits
    // first, it simply stays (the safe direction).
    const pending = {
      ids: clips.map((clip) => clip.id), keys: clips.map(rowKey),
      timer: window.setTimeout(() => commitDelete(), UNDO_MS),
    };
    pendingDeleteRef.current = pending;
    setPendingDelete(pending);
    setToast(null);
  }, [commitDelete]);

  const remove = useCallback((clip: Clip | undefined) => { if (clip) removeClips([clip]); }, [removeClips]);
  const removeSelection = () => { removeClips(items.filter((item) => selection.ids.has(item.id))); selection.clear(); };
  const pinSelection = async (pinned: boolean) => {
    if (bulkRunning.current || !selection.ids.size) return;
    bulkRunning.current = true;
    setBulkBusy(true);
    const ids = [...selection.ids];
    try {
      await api.clipsPinMany(ids, pinned);
      selection.remove(ids);
      showToast(t("selection.completed", { n: ids.length }));
      reload();
    } catch (error) { showToast(errorText(error), ERROR_TOAST_MS); }
    finally { bulkRunning.current = false; setBulkBusy(false); }
  };

  const undoDelete = useCallback(() => {
    const pending = pendingDeleteRef.current;
    if (!pending) return;
    window.clearTimeout(pending.timer);
    pendingDeleteRef.current = null;
    setPendingDelete(null);
    inputRef.current?.focus();
  }, []);

  // Hiding the window ends the undo window: what the user saw deleted is deleted.
  useEffect(() => {
    if (!nativeVisible) commitDelete();
  }, [nativeVisible, commitDelete]);
  useEffect(() => {
    window.addEventListener("pagehide", commitDelete);
    return () => window.removeEventListener("pagehide", commitDelete);
  }, [commitDelete]);

  const toNote = useCallback((clip: Clip | undefined) => {
    if (!clip) return;
    api
      .clipToNote(clip.id)
      .then(() => {
        showToast(t("flyout.toast.noteCreated"));
        inputRef.current?.focus();
      })
      .catch((err) => showToast(errorText(err), ERROR_TOAST_MS));
  }, [showToast, t]);

  const dropOut = useCallback((clip: Clip) => {
    api
      .clipDropToDesktop(clip.id)
      .then((note) => {
        if (note) {
          showToast(t("flyout.toast.noteCreated"));
          inputRef.current?.focus();
        }
      })
      .catch((err) => showToast(errorText(err), ERROR_TOAST_MS));
  }, [showToast, t]);

  const saveFile = useCallback(async (clip: Clip | undefined) => {
    if (clip?.kind !== "image") return;
    try {
      await api.clipSaveFile(clip.id);
    } catch (e) {
      showToast(errorText(e), ERROR_TOAST_MS);
    }
  }, [showToast]);

  const excludeApp = useCallback(async (clip: Clip | undefined) => {
    const exe = validateSourceExe(clip?.sourceExe);
    if (!exe || excludeBusyRef.current) return;
    excludeBusyRef.current = true;
    const alreadyExcluded = excludedAppsRef.current !== null && hasExcludedApp(excludedAppsRef.current, exe);
    const generation = excludedGeneration.current;
    try {
      const updated = await settingsApi.setAppExclusion(exe, true);
      if (generation === excludedGeneration.current) excludedAppsRef.current = updated;
      showToast(
        t(alreadyExcluded ? "flyout.toast.appAlreadyExcluded" : "flyout.toast.appExcluded", { app: exe }),
        EXCLUDE_TOAST_MS,
      );
    } catch (e) {
      showToast(errorText(e), ERROR_TOAST_MS);
    } finally {
      excludeBusyRef.current = false;
    }
  }, [showToast, t]);

  const saveSelection = async () => {
    if (bulkRunning.current || !selection.ids.size) return;
    bulkRunning.current = true;
    setBulkBusy(true);
    const ids = items.filter((item) => selection.ids.has(item.id)).map((item) => item.id);
    try {
      const path = await api.clipsSaveZip(ids);
      if (path) showToast(t("selection.zipSaved", { n: ids.length, path }), ERROR_TOAST_MS);
    } catch (error) { showToast(errorText(error), ERROR_TOAST_MS); }
    finally { bulkRunning.current = false; setBulkBusy(false); }
  };

  const updateTagFilter = useCallback((next: TagFilter) => {
    setTagFilter(next);
    void api.tagPanelSetFilter(next).catch(() => { /* Browser mocks without tag panel keep local state. */ });
  }, []);

  const toggleTagPanel = useCallback(() => {
    const next = !tagPanelOpen;
    setTagPanelOpen(next);
    void api.tagPanelToggle(next)
      .then((open) => { if (typeof open === "boolean") setTagPanelOpen(open); })
      .catch((e) => { setTagPanelOpen(false); showToast(errorText(e), ERROR_TOAST_MS); });
  }, [tagPanelOpen, showToast]);

  const toggleClipsTag = useCallback(async (clipIds: number[], tagId: number, assigned: boolean) => {
    if (clipIds.length === 1) {
      const updated = await api.clipTagToggle(clipIds[0], tagId, assigned);
      if (updated && preview?.id === updated.id) setPreview(updated);
    } else if (clipIds.length > 1) {
      await api.clipsTagMany(clipIds, tagId, assigned);
    }
    const tagName = tagMap.get(tagId)?.name;
    if (tagName) showToast(t(assigned ? "tags.toast.assigned" : "tags.toast.unassigned", { name: tagName }));
    refreshTags();
    reload();
  }, [preview, tagMap, showToast, t, refreshTags, reload]);

  const createAndAssignTag = useCallback(async (clipIds: number[], name: string) => {
    const color = TAG_COLORS[tags.length % TAG_COLORS.length];
    const created = await api.tagCreate(name, color);
    setTags((prev) => (prev.some((x) => x.id === created.id) ? prev : [...prev, created]));
    if (clipIds.length === 1) {
      const updated = await api.clipTagToggle(clipIds[0], created.id, true);
      if (updated && preview?.id === updated.id) setPreview(updated);
    } else if (clipIds.length > 1) {
      await api.clipsTagMany(clipIds, created.id, true);
    }
    showToast(t("tags.toast.createdAndAssigned", { name: created.name }));
    refreshTags();
    reload();
  }, [tags.length, preview, showToast, t, refreshTags, reload]);

  const bulkHandlersRef = useRef({
    all: () => {},
    clear: () => {},
    done: () => {},
    zip: () => {},
    pin: () => {},
    unpin: () => {},
    del: () => {},
    tagToggle: (_tagId: number, _assigned: boolean) => {},
    tagCreateAndAssign: (_name: string) => {},
  });
  bulkHandlersRef.current = {
    all: () => { if (!bulkBusy) selection.all(); },
    clear: () => { if (!bulkBusy) selection.clear(); },
    done: () => { if (!bulkBusy) selection.finish(); },
    zip: () => { void saveSelection(); },
    pin: () => { void pinSelection(true); },
    unpin: () => { void pinSelection(false); },
    del: () => { if (!bulkBusy) removeSelection(); },
    tagToggle: (tagId: number, assigned: boolean) => {
      const ids = [...selection.ids];
      if (!ids.length || bulkRunning.current) return;
      void toggleClipsTag(ids, tagId, assigned).catch((e) => showToast(errorText(e), ERROR_TOAST_MS));
    },
    tagCreateAndAssign: (name: string) => {
      const ids = [...selection.ids];
      if (!ids.length || bulkRunning.current) return;
      void createAndAssignTag(ids, name).catch((e) => showToast(errorText(e), ERROR_TOAST_MS));
    },
  };

  useEffect(() => {
    let disposed = false;
    const sub = listen<{ action: string; tagId?: number | null; assigned?: boolean | null; tagName?: string | null }>(
      "bulkpanel://action",
      (event) => {
        if (disposed || !event.payload) return;
        const h = bulkHandlersRef.current;
        switch (event.payload.action) {
          case "all": h.all(); break;
          case "clear": h.clear(); break;
          case "done": h.done(); break;
          case "zip": h.zip(); break;
          case "pin": h.pin(); break;
          case "unpin": h.unpin(); break;
          case "delete": h.del(); break;
          case "tagToggle":
            if (typeof event.payload.tagId === "number") {
              h.tagToggle(event.payload.tagId, Boolean(event.payload.assigned));
            }
            break;
          case "tagCreateAndAssign":
            if (typeof event.payload.tagName === "string" && event.payload.tagName.trim()) {
              h.tagCreateAndAssign(event.payload.tagName);
            }
            break;
        }
      },
    );
    return () => { disposed = true; void sub.then((off) => off()).catch(() => {}); };
  }, []);

  const selectedIdsList = useMemo(() => [...selection.ids], [selection.ids]);
  useEffect(() => {
    let cancelled = false;
    const active = nativeVisible && selection.active;
    void api.bulkPanelSync({
      active,
      count: selectedIdsList.length,
      available: items.length,
      busy: bulkBusy,
      selectedIds: selectedIdsList,
    }).then((opened) => {
      if (!cancelled) setBulkPanelOpen(opened === true);
    }).catch(() => {
      if (!cancelled) setBulkPanelOpen(false);
    });
    return () => { cancelled = true; };
  }, [nativeVisible, selection.active, selectedIdsList, items.length, bulkBusy]);

  const openMenu = useCallback((clip: Clip, e: { clientX: number; clientY: number }) => {
    const run = (p: Promise<unknown>) => p.catch((err) => showToast(errorText(err), ERROR_TOAST_MS));
    setTagPopover(null);
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: clipMenu(clip, {
        paste: () => paste(clip),
        pastePlain: () => pastePlain(clip),
        copy: () => copy(clip),
        copyPath: () => copyPath(clip),
        copyImageText: () => copyImageText(clip),
        togglePin: () => togglePin(clip),
        manageTags: () => setTagPopover({ x: e.clientX, y: e.clientY, clipIds: [clip.id] }),
        toNote: () => toNote(clip),
        preview: () => setPreview(clip),
        saveFile: () => saveFile(clip),
        pasteAsFile: () => pasteAsFile(clip),
        openLink: () => run(api.clipOpenLink(clip.id)),
        excludeApp: () => void excludeApp(clip),
        remove: () => remove(clip),
      }),
    });
  }, [paste, pastePlain, copy, copyPath, copyImageText, togglePin, toNote, saveFile, pasteAsFile, excludeApp, remove, showToast]);

  const onKeyDown = (e: KeyboardEvent) => {
    // Windows/capture shortcuts must never fall through to clip actions.
    // In particular, Win+Shift+S is not the image-save command Ctrl+S.
    if (isComposingKey(e) || menu || e.metaKey || e.altKey) return;
    const inInput = e.target === inputRef.current;
    const inputHasText = inInput && query.length > 0;
    const ctrl = e.ctrlKey;
    const plain = !ctrl && !e.shiftKey;
    const ctrlOnly = ctrl && !e.shiftKey;

    if (preview) {
      if (plain && (e.key === "Escape" || e.key === " ")) {
        e.preventDefault();
        setPreview(null);
      } else if (!ctrl && e.key === "Tab") {
        e.preventDefault();
        previewRef.current?.focus();
      }
      return;
    }
    // Native buttons/menus retain Enter/Space and normal Tab navigation.
    const onList = inInput || e.target === listRef.current || e.target === document.body;
    if (e.key === "Tab" && ctrl) {
      e.preventDefault();
      const i = TABS.findIndex((x) => x.id === tab);
      setTab(TABS[(i + (e.shiftKey ? TABS.length - 1 : 1)) % TABS.length].id);
      return;
    }
    if (plain && e.key === "Escape") {
      e.preventDefault();
      if (selection.active) { if (!bulkBusy) selection.finish(); }
      else if (query) setQuery("");
      else api.flyoutHide();
      return;
    }
    if (!onList) return;
    if (!inInput && ctrlOnly && e.key.toLowerCase() === "a") {
      e.preventDefault();
      if (!bulkBusy) selection.all();
      return;
    }
    if (!inInput && selection.active) {
      if (ctrlOnly && e.key.toLowerCase() === "s") { e.preventDefault(); void saveSelection(); return; }
      if (e.key === " " && plain && current) { e.preventDefault(); if (!bulkBusy) selection.choose(current.id); return; }
      if (e.key === "Delete" && plain) { e.preventDefault(); if (!bulkBusy) removeSelection(); return; }
      if (ctrlOnly && e.key.toLowerCase() === "p") { e.preventDefault(); void pinSelection(!items.filter((item) => selection.ids.has(item.id)).every((item) => item.pinned)); return; }
      if (!ctrl && e.shiftKey && ["ArrowDown", "ArrowUp"].includes(e.key)) {
        e.preventDefault();
        const next = items[Math.max(0, Math.min(items.length - 1, selected + (e.key === "ArrowDown" ? 1 : -1)))];
        if (next && !bulkBusy) { selection.choose(next.id, true, false, selectedId); setSelectedId(next.id); }
        return;
      }
      if (e.key === "Enter") { e.preventDefault(); return; }
    }
    if (((plain && e.key === "ContextMenu") || (!ctrl && e.key === "F10" && e.shiftKey)) && current) {
      e.preventDefault();
      const rect = document.getElementById(`clip-${current.id}`)?.getBoundingClientRect();
      openMenu(current, { clientX: rect?.left ?? 8, clientY: rect?.top ?? 8 });
      return;
    }
    switch (true) {
      case plain && e.key === "ArrowDown":
        e.preventDefault();
        setSelectedId(items[Math.min(selected + 1, items.length - 1)]?.id ?? null);
        break;
      case plain && e.key === "ArrowUp":
        e.preventDefault();
        setSelectedId(items[Math.max(selected - 1, 0)]?.id ?? null);
        break;
      case !ctrl && e.key === "Enter" && e.shiftKey:
        e.preventDefault();
        pastePlain(current);
        break;
      case plain && e.key === "Enter":
        e.preventDefault();
        paste(current);
        break;
      case ctrlOnly && e.key.toLowerCase() === "c": {
        const input = inputRef.current;
        const selectingText = inInput && input && input.selectionStart !== input.selectionEnd;
        if (!selectingText) {
          e.preventDefault();
          copy(current);
        }
        break;
      }
      case ctrlOnly && e.key.toLowerCase() === "p":
        e.preventDefault();
        togglePin(current);
        break;
      case ctrlOnly && e.key.toLowerCase() === "m":
        e.preventDefault();
        toNote(current);
        break;
      case ctrlOnly && e.key.toLowerCase() === "s":
        e.preventDefault();
        saveFile(current);
        break;
      case plain && e.key === "Delete" && !inputHasText:
        e.preventDefault();
        remove(current);
        break;
      // Ctrl+Z restores the clip deleted a moment ago, unless the search box has text to undo.
      case ctrlOnly && e.key.toLowerCase() === "z" && !inputHasText && pendingDeleteRef.current !== null:
        e.preventDefault();
        undoDelete();
        break;
      case plain && e.key === " " && !inputHasText && !!current:
        e.preventDefault();
        setPreview(current ?? null);
        break;
    }
  };

  // Listen on the window: clicking a card moves focus to <body>, outside this component's tree.
  const keyHandler = useRef(onKeyDown);
  keyHandler.current = onKeyDown;
  useEffect(() => {
    const listener = (e: KeyboardEvent) => keyHandler.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  return (
    <main className={styles.root}>
      {RESIZE_DIRECTIONS.map((direction) => (
        <div
          key={direction}
          className={styles.resizeHandle}
          data-resize-direction={direction}
          aria-hidden="true"
          title={t("flyout.resizeHint")}
          onPointerDown={(event) => startResize(event, direction)}
        />
      ))}
      <div className={styles.panel}>
        <header className={styles.head}>
          <div className={styles.title} title={t("flyout.dragHint")} onMouseDown={onTitleMouseDown}>
            <span role="heading" aria-level={1}>{t("flyout.title")}</span>
            <button
              type="button"
              className={`${styles.headBtn} ${styles.settingsButton}`}
              title={t("flyout.settings")}
              aria-label={t("flyout.settings")}
              onClick={() => {
                // The settings window reads this on open (shared localStorage, same origin).
                localStorage.setItem("pn.settings.section", "clipboard");
                api.openPanel("settings");
              }}
            >
              ⚙
            </button>
            <small>
              {stats
                ? t("flyout.stats", {
                    count: stats.total.toLocaleString(),
                    retention: stats.retentionDays ? t("flyout.retentionDays", { n: stats.retentionDays }) : t("flyout.retentionUnlimited"),
                  })
                : ""}
            </small>
            <UpdateNotice visible={nativeVisible} onDismiss={() => inputRef.current?.focus()} />
            <button
              type="button"
              className={`${styles.headBtn} ${pinned ? styles.on : ""}`}
              title={pinned ? t("flyout.unpin") : t("flyout.pin")}
              aria-label={pinned ? t("flyout.unpin") : t("flyout.pin")}
              aria-pressed={pinned}
              disabled={pinBusy}
              aria-busy={pinBusy}
              onClick={togglePinned}
            >
              <WindowControlIcon kind="top" />
            </button>
            <button
              type="button"
              className={styles.headBtn}
              title={t("flyout.close")}
              aria-label={t("flyout.close")}
              onClick={() => api.flyoutHide()}
            >
              <WindowControlIcon kind="close" />
            </button>
          </div>
          {stats?.capturePaused && (
            <div className={styles.paused} role="status">
              <span><IconLabel text={t("flyout.paused")} /></span>
              <button type="button" onClick={() => settingsApi.setPaused(false).catch((e) => showToast(errorText(e), ERROR_TOAST_MS))}>{t("flyout.resume")}</button>
            </div>
          )}
          <label className={styles.search}>
            🔍
            <input
              ref={inputRef}
              autoFocus
              value={query}
              placeholder={t("flyout.search")}
              aria-label={t("flyout.search")}
              role="combobox"
              aria-controls="clip-list"
              aria-expanded={true}
              aria-activedescendant={current ? `clip-${current.id}` : undefined}
              onChange={(e) => setQuery(e.target.value)}
              spellCheck={false}
            />
          </label>
          <div className={styles.filters}>
          <nav className={styles.tabs} role="tablist" aria-label={t("flyout.filters")}>
            {TABS.map((x) => (
              <button
                key={x.id}
                type="button"
                role="tab"
                aria-label={t(x.label)}
                title={t(x.label)}
                tabIndex={tab === x.id ? 0 : -1}
                aria-selected={tab === x.id}
                aria-controls="clip-list"
                className={`${tab === x.id ? styles.on : ""} ${tabDisplay === "icon" ? styles.iconTab : ""}`}
                onClick={() => {
                  setTab(x.id);
                  inputRef.current?.focus();
                }}
                onKeyDown={(e) => {
                  if (isComposingKey(e.nativeEvent) || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
                  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
                  e.preventDefault();
                  const i = TABS.findIndex((entry) => entry.id === x.id);
                  const next = e.key === "Home" ? 0 : e.key === "End" ? TABS.length - 1 : (i + (e.key === "ArrowLeft" ? TABS.length - 1 : 1)) % TABS.length;
                  setTab(TABS[next].id);
                  (e.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
                }}
              >
                {tabDisplay === "icon" ? <TabIcon tab={x.id} /> : t(x.label)}
              </button>
            ))}
          </nav>
          <div className={styles.filterTools}>
            <button
              type="button"
              className={`${styles.filterIconBtn} ${tagPanelOpen || tagFilterActive ? styles.filterIconBtnOn : ""}`}
              aria-label={t("tags.openPanel")}
              aria-pressed={tagPanelOpen}
              title={tagFilter.untaggedOnly
                ? `${t("tags.openPanel")} (${t("tags.untaggedShort")})`
                : tagFilter.tagIds.length > 0
                  ? `${t("tags.openPanel")} (${tagFilter.tagIds.length})`
                  : t("tags.openPanel")}
              onClick={toggleTagPanel}
            >
              <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 2H2v10l9.29 9.29a1 1 0 0 0 1.41 0l6.59-6.59a1 1 0 0 0 0-1.41Z" />
                <circle cx="7" cy="7" r="1.5" fill="currentColor" stroke="none" />
              </svg>
              {tagFilterActive && (
                <span className={styles.filterIconBadge} aria-hidden="true">
                  {tagFilter.untaggedOnly ? "•" : tagFilter.tagIds.length}
                </span>
              )}
            </button>
            <button
              type="button"
              role="switch"
              aria-checked={pinnedOnly}
              aria-controls="clip-list"
              title={t("flyout.pinnedOnly")}
              className={`${styles.pinnedFilter} ${pinnedOnly ? styles.pinnedFilterOn : ""}`}
              onClick={() => setPinnedFilters((filters) => ({ ...filters, [tab]: !filters[tab] }))}
            >
              <span className={styles.filterTrack} aria-hidden="true"><span /></span>
              <span className={styles.pinnedFilterLabel}>{t("flyout.pinnedOnly")}</span>
            </button>
            <button
              type="button"
              className={`${styles.filterIconBtn} ${selection.active ? styles.filterIconBtnOn : ""}`}
              aria-label={selection.active ? t("selection.done") : t("selection.start")}
              aria-pressed={selection.active}
              title={selection.active ? t("selection.done") : t("selection.start")}
              disabled={bulkBusy || (!selection.active && !items.length)}
              onClick={() => {
                if (selection.active) selection.finish();
                else selection.start();
              }}
            >
              <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="4" width="6" height="6" rx="1.2" />
                <path d="m4.7 7 1.1 1.1 2-2.2" />
                <path d="M12.5 7H21" />
                <rect x="3" y="14" width="6" height="6" rx="1.2" />
                <path d="M12.5 17H21" />
              </svg>
              {selection.active && selection.ids.size > 0 && (
                <span className={styles.filterIconBadge} aria-hidden="true">
                  {selection.ids.size}
                </span>
              )}
            </button>
          </div>
          </div>
        </header>

        {tagFilterActive && (
          <div className={styles.activeTagBar}>
            {tagFilter.untaggedOnly ? (
              <span className={styles.activeTagChip}>{t("tags.untaggedOnly")}</span>
            ) : (
              tagFilter.tagIds.map((id) => {
                const tag = tagMap.get(id);
                if (!tag) return null;
                return (
                  <button
                    key={id}
                    type="button"
                    className={styles.activeTagChip}
                    onClick={() => updateTagFilter({ tagIds: tagFilter.tagIds.filter((x) => x !== id), untaggedOnly: false })}
                  >
                    <span className={styles.tagDot} style={{ background: tag.color }} aria-hidden="true" />
                    <span>{tag.name}</span>
                    <span aria-hidden="true">✕</span>
                  </button>
                );
              })
            )}
            <button
              type="button"
              className={styles.activeTagClear}
              onClick={() => updateTagFilter(EMPTY_TAG_FILTER)}
            >
              {t("tags.showAll")}
            </button>
          </div>
        )}

        <div ref={listRef} id="clip-list" className={`${styles.list} ${tab === "image" ? styles.grid : ""}`} role="listbox" aria-multiselectable={selection.active} tabIndex={0} aria-label={t("flyout.title")} aria-activedescendant={current ? `clip-${current.id}` : undefined} aria-busy={loading}>
          <div className={staleRows.length ? styles.staleRows : styles.rows} aria-hidden={staleRows.length ? true : undefined} inert={staleRows.length > 0}>
              {(staleRows.length ? staleRows : items).map((clip, i) => (
                <ClipCard
                  key={clip.id}
                  clip={clip}
                  tags={clip.tagIds?.map((id) => tagMap.get(id)).filter((tag): tag is Tag => Boolean(tag))}
                  imageGallery={tab === "image"}
                  index={i}
                  selected={staleRows.length === 0 && i === selected}
                  selectionMode={selection.active}
                  checked={selection.ids.has(clip.id)}
                  busy={bulkBusy}
                  onSelect={selectCard}
                  onCopy={copy}
                  onPin={togglePin}
                  onTag={(target, anchor) => {
                    setMenu(null);
                    setTagPopover({ x: anchor.x, y: anchor.y, clipIds: [target.id] });
                  }}
                  onTagClick={(tagId) => updateTagFilter({ tagIds: [tagId], untaggedOnly: false })}
                  onDelete={remove}
                  onContextMenu={openMenu}
                  onDragOut={dropOut}
                  onImageHover={imageHover}
                  onImageLeave={cancelImageHover}
                />
              ))}
          </div>
          {items.length === 0 && !loading && !error && (
            <div className={styles.empty}>
              {query ? t("common.noResults")
                : tagFilterActive ? t("tags.emptyFiltered")
                : pinnedOnly ? t("flyout.emptyPinned")
                : tab !== "all" ? t("flyout.emptyKind")
                : stats?.capturePaused ? t("flyout.emptyPaused")
                : <>{t("flyout.empty")}{flyoutShortcut && <><br /><small>{t("flyout.emptyShortcut", { keys: flyoutShortcut })}</small></>}</>}
              {(pinnedOnly || tagFilterActive || (tab !== "all" && !query)) && (
                <div>
                  <button type="button" className={styles.emptyAction} onClick={() => {
                    setPinnedFilters(emptyPinnedFilters());
                    updateTagFilter(EMPTY_TAG_FILTER);
                    setTab("all");
                  }}>{t("flyout.clearFilters")}</button>
                </div>
              )}
            </div>
          )}
          <div ref={sentinelRef} style={{ height: 1 }} />
        </div>
        {loading && staleRows.length === 0 && <div className={styles.status} role="status">{t("common.loading")}</div>}
        {error && <div className={styles.status} role="alert">{error} <button type="button" onClick={reload}>{t("common.retry")}</button></div>}
        {(pendingDelete || toast) && (
          <div className={`${styles.toast} ${pendingDelete ? styles.undoToast : ""}`} role="status" aria-live="polite" style={{ zIndex: 60 }} onClick={() => setToast(null)}>
            <span>
              {toast}
              {toast && pendingDelete && <br />}
              {pendingDelete && (pendingDelete.ids.length === 1 ? t("flyout.toast.deleted") : t("selection.deleted", { n: pendingDelete.ids.length }))}
            </span>
            {pendingDelete && <button type="button" onClick={(event) => { event.stopPropagation(); undoDelete(); }}>{t("common.undo")}</button>}
          </div>
        )}
        {selection.active && !bulkPanelOpen && (
          <SelectionBar className={styles.bulkFallbackBar} selection={selection} available={items.length} busy={bulkBusy}>
            <button type="button" onClick={() => void saveSelection()}>{t("selection.downloadZip")}</button>
            <button
              type="button"
              onClick={(e) => {
                const ids = [...selection.ids];
                if (!ids.length) return;
                const rect = e.currentTarget.getBoundingClientRect();
                setTagPopover({ x: rect.left, y: Math.max(8, rect.top - 220), clipIds: ids });
              }}
            >
              {t("selection.tag")}
            </button>
            <button type="button" onClick={() => void pinSelection(true)}>{t("selection.pin")}</button>
            <button type="button" onClick={() => void pinSelection(false)}>{t("selection.unpin")}</button>
            <button type="button" onClick={removeSelection}>{t("selection.delete")}</button>
          </SelectionBar>
        )}
        {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={closeMenu} />}
        {tagPopover && (
          <ClipTagPopover
            x={tagPopover.x}
            y={tagPopover.y}
            clips={items.filter((item) => tagPopover.clipIds.includes(item.id))}
            tags={tags}
            onToggleTag={toggleClipsTag}
            onCreateAndAssign={createAndAssignTag}
            onClose={() => setTagPopover(null)}
          />
        )}
        {preview && (
          <ClipDetailModal
            clip={items.find((item) => item.id === preview.id) ?? preview}
            tags={tags}
            closeRef={previewRef}
            onCopy={copy}
            onToggleTag={(clipId, tagId, assigned) => toggleClipsTag([clipId], tagId, assigned)}
            onCreateAndAssign={(clipId, name) => createAndAssignTag([clipId], name)}
            onClose={() => setPreview(null)}
          />
        )}
      </div>
      {hoverImage && !menu && !preview && !tagPopover && (
        <div
          className={styles.hoverPreview}
          data-image-hover-preview=""
          data-image-hover-source={hoverImage.id}
          aria-hidden="true"
          style={{ left: hoverImage.left, top: hoverImage.top, width: hoverImage.width, height: hoverImage.height }}
        >
          <img src={hoverImage.src} alt="" draggable={false} onError={cancelImageHover} />
        </div>
      )}
    </main>
  );
}
