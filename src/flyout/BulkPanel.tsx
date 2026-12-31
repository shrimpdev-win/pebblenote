import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { api, type BulkPanelState, type Tag } from "../lib/api";
import { errorText } from "../lib/errors";
import { Icon } from "../lib/Icon";
import { isComposingKey } from "../lib/keyboard";
import { uiZoom } from "../lib/theme";
import { TAG_COLORS } from "./TagPanel";
import styles from "./BulkPanel.module.css";

const WIDTH = 276;
const BASE_HEIGHT = 368;
const MAX_HEIGHT = 600;

const EMPTY_STATE: BulkPanelState = {
  active: true,
  count: 0,
  available: 0,
  busy: false,
  selectedIds: [],
};

function measureRequiredCssHeight(
  panelEl: HTMLDivElement | null,
  actionsInnerEl: HTMLDivElement | null,
): number {
  if (!panelEl) return BASE_HEIGHT;
  const style = getComputedStyle(panelEl);
  const borderY = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
  let total = borderY;
  for (const child of Array.from(panelEl.children)) {
    if (!(child instanceof HTMLElement)) continue;
    total += actionsInnerEl && child.contains(actionsInnerEl)
      ? actionsInnerEl.offsetHeight
      : child.offsetHeight;
  }
  return Math.ceil(total) + 2;
}

export default function BulkPanel({ themeVersion }: { themeVersion: number }) {
  const t = useT();
  const [bulk, setBulk] = useState<BulkPanelState>(EMPTY_STATE);
  const [loaded, setLoaded] = useState(false);
  const [tagDrawerOpen, setTagDrawerOpen] = useState(false);
  const [tags, setTags] = useState<Tag[]>([]);
  const [newTagName, setNewTagName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const actionsInnerRef = useRef<HTMLDivElement>(null);
  const tagButtonRef = useRef<HTMLButtonElement>(null);
  const lastFitRef = useRef("");
  const tagsReqRef = useRef(0);
  const stateReqRef = useRef(0);

  const loadTags = useCallback(async () => {
    const req = ++tagsReqRef.current;
    try {
      const list = await api.tagsList();
      if (req === tagsReqRef.current && Array.isArray(list)) setTags(list);
    } catch (e) {
      if (req === tagsReqRef.current) setError(errorText(e));
    }
  }, []);

  const refreshState = useCallback(async () => {
    const req = ++stateReqRef.current;
    try {
      const next = await api.bulkPanelGetState();
      if (req === stateReqRef.current && next) {
        setBulk(next);
        setError(null);
      }
    } catch (e) {
      if (req === stateReqRef.current) setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    let disposed = false;
    let receivedLiveState = false;
    const subs = [
      listen<BulkPanelState>("bulkpanel://state", (event) => {
        if (disposed || !event.payload) return;
        receivedLiveState = true;
        ++stateReqRef.current;
        setBulk(event.payload);
        setError(null);
      }),
      listen("tags://changed", () => {
        if (!disposed) void loadTags();
      }),
    ];

    const subscribeAndLoad = async () => {
      let listenFailed = false;
      try {
        await Promise.all(subs);
      } catch (e) {
        listenFailed = true;
        if (!disposed) setError(errorText(e));
      }
      if (disposed) return;

      const stateReq = ++stateReqRef.current;
      const tagsReq = ++tagsReqRef.current;
      const [stateRes, tagsRes] = await Promise.allSettled([api.bulkPanelGetState(), api.tagsList()]);
      if (disposed) return;

      let loadFailed = false;
      if (stateRes.status === "fulfilled") {
        if (stateReq === stateReqRef.current && stateRes.value && !receivedLiveState) {
          setBulk(stateRes.value);
        }
      } else {
        loadFailed = true;
        setError(errorText(stateRes.reason));
      }

      if (tagsRes.status === "fulfilled") {
        if (tagsReq === tagsReqRef.current && Array.isArray(tagsRes.value)) {
          setTags(tagsRes.value);
        }
      } else if (!loadFailed) {
        loadFailed = true;
        setError(errorText(tagsRes.reason));
      }

      if (!listenFailed && !loadFailed) setError(null);
      setLoaded(true);
    };
    void subscribeAndLoad();

    const onFocus = () => {
      if (disposed) return;
      void refreshState();
      void loadTags();
    };
    window.addEventListener("focus", onFocus);

    return () => {
      disposed = true;
      window.removeEventListener("focus", onFocus);
      subs.forEach((p) => p.then((off) => off()).catch(() => {}));
    };
  }, [loadTags, refreshState]);

  useLayoutEffect(() => {
    if (!loaded) return;
    const zoom = uiZoom();
    const width = Math.round(WIDTH * zoom);
    const measured = measureRequiredCssHeight(panelRef.current, actionsInnerRef.current);
    const height = Math.min(MAX_HEIGHT, Math.round(Math.max(BASE_HEIGHT, measured) * zoom));
    const key = `${width}x${height}`;
    if (lastFitRef.current === key) return;
    lastFitRef.current = key;
    void api.bulkPanelFit(width, height).catch(() => {});
  }, [loaded, tagDrawerOpen, tags.length, error, themeVersion]);

  const act = useCallback((action: string, extra?: { tagId?: number; assigned?: boolean; tagName?: string }) => {
    setError(null);
    void api.bulkPanelAction(action, extra).catch((e) => {
      setError(errorText(e));
    });
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (tagDrawerOpen) {
          setTagDrawerOpen(false);
          // Focus inside the drawer would otherwise fall to the page.
          tagButtonRef.current?.focus();
        } else act("done");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tagDrawerOpen, act]);

  const hasSelection = bulk.count > 0;
  const disabledActions = bulk.busy || !hasSelection;

  const createAndAssign = () => {
    const trimmed = newTagName.trim();
    if (!trimmed || disabledActions) return;
    act("tagCreateAndAssign", { tagName: trimmed });
    setNewTagName("");
  };

  return (
    <div ref={panelRef} className={styles.panel} data-bulk-panel="" role="group" aria-label={t("selection.actions")} aria-busy={bulk.busy}>
      <div className={styles.head}>
        <span className={styles.count} role="status">{t("selection.count", { n: bulk.count })}</span>
        <button
          type="button"
          className={styles.closeBtn}
          title={t("selection.done")}
          aria-label={t("selection.done")}
          disabled={bulk.busy}
          onClick={() => act("done")}
        >
          <Icon name="close" />
        </button>
      </div>

      <div className={styles.quickRow}>
        <button
          type="button"
          disabled={!bulk.available || bulk.busy}
          title={t("selection.loadedHint")}
          onClick={() => act("all")}
        >
          {t("selection.allLoaded")}
        </button>
        <button
          type="button"
          disabled={!hasSelection || bulk.busy}
          onClick={() => act("clear")}
        >
          {t("selection.clear")}
        </button>
      </div>

      <div className={styles.actions} data-bulk-actions="">
        <div ref={actionsInnerRef} className={styles.actionsInner}>
          <button
            ref={tagButtonRef}
            type="button"
            className={`${styles.actionBtn} ${tagDrawerOpen ? styles.actionBtnOn : ""}`}
            disabled={disabledActions}
            aria-expanded={tagDrawerOpen}
            onClick={() => {
              if (!tagDrawerOpen) void loadTags();
              setTagDrawerOpen((open) => !open);
            }}
          >
            <Icon name="tag" />
            <span>{t("selection.tag")}</span>
            <span className={styles.chevron}><Icon name="chevronDown" size={14} /></span>
          </button>

          {tagDrawerOpen && (
            <div className={styles.tagDrawer}>
              <div className={styles.tagList}>
                {tags.length === 0 ? (
                  <div className={styles.tagEmpty}>{t("tags.popoverEmpty")}</div>
                ) : (
                  tags.map((tag) => (
                    <div key={tag.id} className={styles.tagItem}>
                      <span className={styles.tagMark} aria-hidden="true">
                        <span style={{ background: tag.color || TAG_COLORS[0] }} />
                      </span>
                      <span className={styles.tagName} title={tag.name}>{tag.name}</span>
                      <button
                        type="button"
                        className={styles.tagOp}
                        disabled={disabledActions}
                        title={`${tag.name}: ${t("common.add")}`}
                        aria-label={`${tag.name}: ${t("common.add")}`}
                        onClick={() => act("tagToggle", { tagId: tag.id, assigned: true })}
                      >
                        <Icon name="plus" size={14} />
                      </button>
                      <button
                        type="button"
                        className={styles.tagOp}
                        disabled={disabledActions}
                        title={`${tag.name}: ${t("common.remove")}`}
                        aria-label={`${tag.name}: ${t("common.remove")}`}
                        onClick={() => act("tagToggle", { tagId: tag.id, assigned: false })}
                      >
                        <Icon name="minus" size={14} />
                      </button>
                    </div>
                  ))
                )}
              </div>
              <div className={styles.tagAdd}>
                <input
                  type="text"
                  maxLength={40}
                  value={newTagName}
                  placeholder={t("tags.quickAddPlaceholder")}
                  aria-label={t("tags.quickAddPlaceholder")}
                  disabled={disabledActions}
                  onChange={(e) => setNewTagName(e.target.value)}
                  onKeyDown={(e) => {
                    if (isComposingKey(e.nativeEvent)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      createAndAssign();
                    }
                  }}
                />
                <button
                  type="button"
                  disabled={disabledActions || !newTagName.trim()}
                  title={t("common.add")}
                  aria-label={t("common.add")}
                  onClick={createAndAssign}
                >
                  <Icon name="plus" size={14} />
                </button>
              </div>
            </div>
          )}

          <button type="button" className={styles.actionBtn} disabled={disabledActions} onClick={() => act("pin")}>
            <Icon name="pin" />
            <span>{t("selection.pin")}</span>
          </button>
          <button type="button" className={styles.actionBtn} disabled={disabledActions} onClick={() => act("unpin")}>
            <Icon name="unpin" />
            <span>{t("selection.unpin")}</span>
          </button>
          <button type="button" className={styles.actionBtn} disabled={disabledActions} onClick={() => act("zip")}>
            <Icon name="archive" />
            <span>{t("selection.downloadZip")}</span>
          </button>
          <hr className={styles.rule} />
          <button type="button" className={`${styles.actionBtn} ${styles.actionDanger}`} disabled={disabledActions} onClick={() => act("delete")}>
            <Icon name="trash" />
            <span>{t("selection.delete")}</span>
          </button>
        </div>
      </div>

      {error && <div className={styles.error} role="alert">{error}</div>}

      <div className={styles.foot}>
        <button type="button" className={styles.doneBtn} disabled={bulk.busy} onClick={() => act("done")}>
          {t("selection.done")}
        </button>
      </div>
    </div>
  );
}
