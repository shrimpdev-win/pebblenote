import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../i18n";
import { api, type BulkPanelState, type Tag } from "../lib/api";
import { isComposingKey } from "../lib/keyboard";
import { uiZoom } from "../lib/theme";
import { WindowControlIcon } from "../lib/WindowControlIcon";
import { TAG_COLORS } from "./TagPanel";
import styles from "./BulkPanel.module.css";

const WIDTH = 248;
const BASE_HEIGHT = 310;
const TAG_EXTRA_MAX = 220;

const EMPTY_STATE: BulkPanelState = {
  active: true,
  count: 0,
  available: 0,
  busy: false,
  selectedIds: [],
};

export default function BulkPanel({ themeVersion }: { themeVersion: number }) {
  const t = useT();
  const [bulk, setBulk] = useState<BulkPanelState>(EMPTY_STATE);
  const [loaded, setLoaded] = useState(false);
  const [tagDrawerOpen, setTagDrawerOpen] = useState(false);
  const [tags, setTags] = useState<Tag[]>([]);
  const [newTagName, setNewTagName] = useState("");
  const lastFitRef = useRef("");

  const loadTags = useCallback(() => {
    void api.tagsList().then((list) => {
      if (Array.isArray(list)) setTags(list);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    let disposed = false;
    void Promise.all([api.bulkPanelGetState(), api.tagsList()])
      .then(([initial, tagList]) => {
        if (disposed) return;
        if (initial) setBulk(initial);
        if (Array.isArray(tagList)) setTags(tagList);
        setLoaded(true);
      })
      .catch(() => { if (!disposed) setLoaded(true); });

    const subs = [
      listen<BulkPanelState>("bulkpanel://state", (event) => {
        if (!disposed && event.payload) setBulk(event.payload);
      }),
      listen("tags://changed", () => { if (!disposed) loadTags(); }),
    ];
    return () => {
      disposed = true;
      subs.forEach((p) => p.then((off) => off()).catch(() => {}));
    };
  }, [loadTags]);

  useLayoutEffect(() => {
    if (!loaded) return;
    const zoom = uiZoom();
    const extra = tagDrawerOpen ? Math.min(TAG_EXTRA_MAX, 76 + Math.max(tags.length, 1) * 32) : 0;
    const width = Math.round(WIDTH * zoom);
    const height = Math.round((BASE_HEIGHT + extra) * zoom);
    const key = `${width}x${height}`;
    if (lastFitRef.current === key) return;
    lastFitRef.current = key;
    void api.bulkPanelFit(width, height).catch(() => {});
  }, [loaded, tagDrawerOpen, tags.length, themeVersion]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (tagDrawerOpen) setTagDrawerOpen(false);
        else void api.bulkPanelAction("done");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tagDrawerOpen]);

  const act = (action: string, extra?: { tagId?: number; assigned?: boolean; tagName?: string }) => {
    void api.bulkPanelAction(action, extra).catch(() => {});
  };

  const hasSelection = bulk.count > 0;
  const disabledActions = bulk.busy || !hasSelection;

  const createAndAssign = () => {
    const trimmed = newTagName.trim();
    if (!trimmed || disabledActions) return;
    act("tagCreateAndAssign", { tagName: trimmed });
    setNewTagName("");
  };

  return (
    <div className={styles.panel} data-bulk-panel="" role="group" aria-label={t("selection.actions")} aria-busy={bulk.busy}>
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
          <WindowControlIcon kind="close" />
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

      <div className={styles.actions}>
        <button
          type="button"
          className={`${styles.actionBtn} ${tagDrawerOpen ? styles.actionBtnOn : ""}`}
          disabled={disabledActions}
          aria-expanded={tagDrawerOpen}
          onClick={() => {
            if (!tagDrawerOpen) loadTags();
            setTagDrawerOpen((open) => !open);
          }}
        >
          <svg aria-hidden="true" focusable="false" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 2H2v10l9.29 9.29a1 1 0 0 0 1.41 0l6.59-6.59a1 1 0 0 0 0-1.41Z" />
            <circle cx="7" cy="7" r="1.5" fill="currentColor" stroke="none" />
          </svg>
          <span>{t("selection.tag")}</span>
          <span className={styles.chevron} aria-hidden="true">{tagDrawerOpen ? "▴" : "▾"}</span>
        </button>

        {tagDrawerOpen && (
          <div className={styles.tagDrawer}>
            <div className={styles.tagList}>
              {tags.length === 0 ? (
                <div className={styles.tagEmpty}>{t("tags.popoverEmpty")}</div>
              ) : (
                tags.map((tag) => (
                  <div key={tag.id} className={styles.tagItem}>
                    <span className={styles.tagDot} style={{ background: tag.color || TAG_COLORS[0] }} aria-hidden="true" />
                    <span className={styles.tagName}>{tag.name}</span>
                    <button
                      type="button"
                      className={styles.tagOp}
                      disabled={disabledActions}
                      title={`${tag.name} +`}
                      onClick={() => act("tagToggle", { tagId: tag.id, assigned: true })}
                    >
                      +{t("common.add")}
                    </button>
                    <button
                      type="button"
                      className={styles.tagOpRemove}
                      disabled={disabledActions}
                      title={`${tag.name} -`}
                      onClick={() => act("tagToggle", { tagId: tag.id, assigned: false })}
                    >
                      ✕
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
              <button type="button" disabled={disabledActions || !newTagName.trim()} onClick={createAndAssign}>
                +
              </button>
            </div>
          </div>
        )}

        <button type="button" className={styles.actionBtn} disabled={disabledActions} onClick={() => act("pin")}>
          <span aria-hidden="true">📌</span>
          <span>{t("selection.pin")}</span>
        </button>
        <button type="button" className={styles.actionBtn} disabled={disabledActions} onClick={() => act("unpin")}>
          <span aria-hidden="true">📍</span>
          <span>{t("selection.unpin")}</span>
        </button>
        <button type="button" className={styles.actionBtn} disabled={disabledActions} onClick={() => act("zip")}>
          <span aria-hidden="true">📦</span>
          <span>{t("selection.downloadZip")}</span>
        </button>
        <button type="button" className={`${styles.actionBtn} ${styles.actionDanger}`} disabled={disabledActions} onClick={() => act("delete")}>
          <span aria-hidden="true">🗑</span>
          <span>{t("selection.delete")}</span>
        </button>
      </div>

      <div className={styles.foot}>
        <button type="button" className={styles.doneBtn} disabled={bulk.busy} onClick={() => act("done")}>
          {t("selection.done")}
        </button>
      </div>
    </div>
  );
}
