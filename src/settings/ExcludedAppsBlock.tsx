import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "../i18n";
import { settingsApi, type AppRule, type ExclusionCandidate, type ExclusionCandidates, type Tag } from "../lib/api";
import { errorText } from "../lib/errors";
import {
  matchExclusionCandidates,
  normalizeExclusionCandidates,
  prepareManualExeInput,
} from "../lib/exclusions";
import { isComposingKey } from "../lib/keyboard";
import styles from "./Settings.module.css";

type PickerTab = "running" | "recent";
const EMPTY_CANDIDATES: readonly ExclusionCandidate[] = [];

function findAppRule(rules: readonly AppRule[], exe: string): AppRule | null {
  const key = exe.trim().toLowerCase();
  if (!key) return null;
  for (const rule of rules) {
    if (rule.exe === exe || rule.exe.trim().toLowerCase() === key) return rule;
  }
  return null;
}

interface Props {
  rules: AppRule[];
  tags: Tag[];
  settingsBusy: boolean;
  onAdd: (exe: string) => Promise<boolean>;
  onUpsertRule: (exe: string, exclude: boolean, autoTagIds: number[]) => Promise<boolean>;
  onRemove: (rule: AppRule) => Promise<boolean>;
  onCreateTag: (name: string) => Promise<Tag | null>;
  onBrowse: () => Promise<boolean>;
  onInvalidInput: () => void;
}

export function ExcludedAppsBlock({
  rules,
  tags,
  settingsBusy,
  onAdd,
  onUpsertRule,
  onRemove,
  onCreateTag,
  onBrowse,
  onInvalidInput,
}: Props) {
  const t = useT();
  const pickerId = useId();
  const pickerTitleId = useId();

  const [newApp, setNewApp] = useState("");
  const [pickerTab, setPickerTab] = useState<PickerTab | null>(null);
  const [pickerQuery, setPickerQuery] = useState("");
  const [candidates, setCandidates] = useState<ExclusionCandidates | null>(null);
  const [candidatesLoading, setCandidatesLoading] = useState(false);
  const [candidatesError, setCandidatesError] = useState<string | null>(null);
  const [tagPopoverExe, setTagPopoverExe] = useState<string | null>(null);
  const [newTagName, setNewTagName] = useState("");
  const [tagBusy, setTagBusy] = useState(false);

  const mountedRef = useRef(true);
  const candidatesGeneration = useRef(0);
  const selectingRef = useRef(false);
  const submittingRef = useRef(false);
  const tagActionRef = useRef(false);

  const runningBtnRef = useRef<HTMLButtonElement>(null);
  const recentBtnRef = useRef<HTMLButtonElement>(null);
  const browseBtnRef = useRef<HTMLButtonElement>(null);
  const pickerPanelRef = useRef<HTMLElement>(null);
  const pickerSearchRef = useRef<HTMLInputElement>(null);
  const pickerCloseRef = useRef<HTMLButtonElement>(null);
  const pickerTriggerRef = useRef<PickerTab | null>(null);
  const restoreFocusRef = useRef<PickerTab | "browse" | null>(null);
  const pickerOwnsFocus = useRef(false);
  const prevPickerOpen = useRef(false);
  const tagPopoverRef = useRef<HTMLDivElement>(null);
  const tagTriggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      candidatesGeneration.current++;
    };
  }, []);

  useEffect(() => {
    if (tagPopoverExe && !rules.some((rule) => rule.exe === tagPopoverExe)) {
      setTagPopoverExe(null);
      setNewTagName("");
    }
  }, [rules, tagPopoverExe]);

  const closeTagPopover = useCallback((restoreFocus = false) => {
    const exe = tagPopoverExe;
    setTagPopoverExe(null);
    setNewTagName("");
    if (restoreFocus && exe) {
      const trigger = tagTriggerRefs.current.get(exe);
      if (trigger?.isConnected) trigger.focus();
    }
  }, [tagPopoverExe]);

  useEffect(() => {
    if (!tagPopoverExe) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (tagPopoverRef.current?.contains(target)) return;
      const trigger = tagTriggerRefs.current.get(tagPopoverExe);
      if (trigger?.contains(target)) return;
      setTagPopoverExe(null);
      setNewTagName("");
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) {
        return;
      }
      const active = document.activeElement;
      const insidePopover = active instanceof Node && Boolean(tagPopoverRef.current?.contains(active));
      const onTrigger = active === tagTriggerRefs.current.get(tagPopoverExe);
      const lostFocus = active === document.body && !pickerOwnsFocus.current;
      if (!insidePopover && !onTrigger && !lostFocus) return;
      event.preventDefault();
      event.stopPropagation();
      closeTagPopover(true);
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [tagPopoverExe, closeTagPopover]);

  const pickerOpen = pickerTab !== null;

  useEffect(() => {
    if (!pickerOpen) {
      pickerOwnsFocus.current = false;
      return;
    }
    const inside = (target: EventTarget | null) =>
      target instanceof Node && Boolean(pickerPanelRef.current?.contains(target));
    const onFocusIn = (event: FocusEvent) => {
      // Disabling a selected candidate or the outer fieldset can drop focus to body temporarily.
      if (event.target !== document.body) pickerOwnsFocus.current = inside(event.target);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!inside(event.target)) pickerOwnsFocus.current = false;
    };
    const onBlur = () => {
      pickerOwnsFocus.current = false;
    };
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [pickerOpen]);

  const closePicker = useCallback((restoreFocus = false) => {
    candidatesGeneration.current++;
    restoreFocusRef.current = restoreFocus ? pickerTriggerRef.current : null;
    setPickerTab(null);
    setPickerQuery("");
    setCandidatesLoading(false);
    setCandidatesError(null);
  }, []);

  useEffect(() => {
    const justOpened = pickerOpen && !prevPickerOpen.current;
    prevPickerOpen.current = pickerOpen;
    if (settingsBusy) return;

    if (justOpened) {
      pickerOwnsFocus.current = true;
      (pickerSearchRef.current ?? pickerCloseRef.current)?.focus();
      return;
    }

    if (!pickerOpen && restoreFocusRef.current) {
      const target = restoreFocusRef.current;
      restoreFocusRef.current = null;
      if (target === "browse" && document.activeElement !== document.body) return;
      const button =
        target === "running"
          ? runningBtnRef.current
          : target === "recent"
            ? recentBtnRef.current
            : browseBtnRef.current;
      if (button?.isConnected) button.focus();
      return;
    }

    if (pickerOpen && pickerOwnsFocus.current && document.activeElement === document.body) {
      (pickerSearchRef.current ?? pickerCloseRef.current)?.focus();
      return;
    }

    if (restoreFocusRef.current === "browse" && document.activeElement === document.body) {
      restoreFocusRef.current = null;
      if (browseBtnRef.current?.isConnected) browseBtnRef.current.focus();
    }
  }, [pickerOpen, settingsBusy]);

  // Allow Escape to close the open picker from anywhere inside it (or its trigger buttons).
  useEffect(() => {
    if (!pickerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) {
        return;
      }
      const active = document.activeElement;
      const insidePicker = active instanceof Node && Boolean(pickerPanelRef.current?.contains(active));
      const onTrigger = active === runningBtnRef.current || active === recentBtnRef.current;
      const lostInsidePicker = pickerOwnsFocus.current && active === document.body;
      if (!insidePicker && !onTrigger && !lostInsidePicker) return;
      event.preventDefault();
      event.stopPropagation();
      closePicker(true);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [pickerOpen, closePicker]);

  const loadCandidates = useCallback(async () => {
    const generation = ++candidatesGeneration.current;
    setCandidatesLoading(true);
    setCandidatesError(null);
    try {
      const result = await settingsApi.listExclusionCandidates();
      if (!mountedRef.current || generation !== candidatesGeneration.current) return;
      setCandidates(result);
      setCandidatesLoading(false);
    } catch (error) {
      if (!mountedRef.current || generation !== candidatesGeneration.current) return;
      setCandidatesError(errorText(error));
      setCandidatesLoading(false);
    }
  }, []);

  const openPicker = (tab: PickerTab) => {
    if (pickerTab === tab) {
      closePicker(true);
      return;
    }
    const wasClosed = pickerTab === null;
    pickerTriggerRef.current = tab;
    restoreFocusRef.current = null;
    setPickerTab(tab);
    setPickerQuery("");
    // Fetch only on open (or retry after error), never on mount or tab switch with fresh data.
    if (wasClosed || (!candidates && !candidatesLoading) || candidatesError !== null) {
      void loadCandidates();
    }
  };

  const selectCandidate = async (exe: string) => {
    if (selectingRef.current || settingsBusy || findAppRule(rules, exe) !== null) return;
    selectingRef.current = true;
    try {
      await onAdd(exe);
    } finally {
      selectingRef.current = false;
    }
  };

  const handleBrowse = async () => {
    if (settingsBusy) return;
    restoreFocusRef.current = "browse";
    await onBrowse();
  };

  const handleToggleTag = async (rule: AppRule, tagId: number) => {
    if (settingsBusy || tagActionRef.current) return;
    tagActionRef.current = true;
    setTagBusy(true);
    try {
      const exists = rule.autoTagIds.includes(tagId);
      const nextIds = exists
        ? rule.autoTagIds.filter((id) => id !== tagId)
        : [...rule.autoTagIds, tagId];
      // Assigning a tag while excluded automatically switches to recording + auto-tagging in one step.
      const nextExclude = !exists && rule.exclude ? false : rule.exclude;
      await onUpsertRule(rule.exe, nextExclude, nextIds);
    } finally {
      tagActionRef.current = false;
      if (mountedRef.current) setTagBusy(false);
    }
  };

  const handleCreateAndAssignTag = async (rule: AppRule) => {
    const trimmed = newTagName.trim();
    if (!trimmed || settingsBusy || tagActionRef.current) return;
    tagActionRef.current = true;
    setTagBusy(true);
    try {
      const existingTag = tags.find((tag) => tag.name.toLowerCase() === trimmed.toLowerCase());
      const targetTag = existingTag ?? (await onCreateTag(trimmed));
      if (!targetTag) return;
      const nextIds = rule.autoTagIds.includes(targetTag.id)
        ? rule.autoTagIds
        : [...rule.autoTagIds, targetTag.id];
      const nextExclude = rule.exclude ? false : rule.exclude;
      const saved = await onUpsertRule(rule.exe, nextExclude, nextIds);
      if (saved && mountedRef.current) setNewTagName("");
    } finally {
      tagActionRef.current = false;
      if (mountedRef.current) setTagBusy(false);
    }
  };

  const tagMap = useMemo(() => new Map(tags.map((tag) => [tag.id, tag])), [tags]);

  const rawList = pickerTab === "running"
    ? (candidates?.running ?? EMPTY_CANDIDATES)
    : pickerTab === "recent"
      ? (candidates?.recent ?? EMPTY_CANDIDATES)
      : EMPTY_CANDIDATES;
  const validItems = useMemo(() => normalizeExclusionCandidates(rawList), [rawList]);
  const filteredItems = useMemo(
    () => matchExclusionCandidates(validItems, pickerQuery),
    [validItems, pickerQuery],
  );

  return (
    <>
      {rules.length > 0 && (
        <ul className={styles.appRules}>
          {rules.map((rule) => {
            const assignedTags = rule.autoTagIds
              .map((id) => tagMap.get(id))
              .filter((tag): tag is Tag => Boolean(tag));
            const popoverOpen = tagPopoverExe === rule.exe;
            return (
              <li
                key={rule.exe}
                className={`${styles.appRuleItem} ${rule.exclude ? styles.appRuleExcluded : ""}`}
              >
                <div className={styles.appRuleHead}>
                  <span className={styles.appLabel}>{rule.exe}</span>
                  <div className={styles.appRuleActions}>
                    <span className={styles.appRuleSwitchWrap}>
                      <span className={styles.appRuleSwitchLabel} aria-hidden="true">
                        {t("settings.appRulesExclude")}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-label={`${rule.exe}: ${t("settings.appRulesExclude")}`}
                        aria-checked={rule.exclude}
                        disabled={settingsBusy}
                        className={`${styles.toggle} ${styles.toggleCompact} ${rule.exclude ? styles.toggleOn : ""}`}
                        onClick={() => void onUpsertRule(rule.exe, !rule.exclude, rule.autoTagIds)}
                      >
                        <span />
                      </button>
                    </span>
                    <button
                      type="button"
                      className={styles.appRuleRemove}
                      aria-label={`${rule.exe}: ${t("common.remove")}`}
                      title={t("common.remove")}
                      onClick={() => void onRemove(rule)}
                    >
                      ✕
                    </button>
                  </div>
                </div>

                <div className={styles.appRuleTags}>
                  {assignedTags.map((tag) => (
                    <span
                      key={tag.id}
                      className={`${styles.appTagChip} ${rule.exclude ? styles.appTagChipMuted : ""}`}
                    >
                      <span className={styles.appTagDot} style={{ background: tag.color }} aria-hidden="true" />
                      <span className={styles.appTagName}>{tag.name}</span>
                      <button
                        type="button"
                        className={styles.appTagChipRemove}
                        aria-label={t("settings.appRulesTagRemove", { app: rule.exe, tag: tag.name })}
                        title={t("common.remove")}
                        disabled={settingsBusy || tagBusy}
                        onClick={() => void handleToggleTag(rule, tag.id)}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  {rule.exclude ? (
                    <span className={styles.appRuleNote}>{t("settings.appRulesExcludedHint")}</span>
                  ) : assignedTags.length === 0 ? (
                    <span className={styles.appRuleNote}>{t("settings.appRulesNoTags")}</span>
                  ) : null}
                  <button
                    ref={(el) => {
                      if (el) tagTriggerRefs.current.set(rule.exe, el);
                      else tagTriggerRefs.current.delete(rule.exe);
                    }}
                    type="button"
                    className={`${styles.appTagAddBtn} ${popoverOpen ? styles.appTagAddBtnOn : ""}`}
                    aria-expanded={popoverOpen}
                    aria-label={`${rule.exe}: ${t("settings.appRulesAddTag")}`}
                    onClick={() => {
                      setTagPopoverExe((prev) => (prev === rule.exe ? null : rule.exe));
                      setNewTagName("");
                    }}
                  >
                    {t("settings.appRulesAddTag")}
                  </button>
                </div>

                {popoverOpen && (
                  <div
                    ref={tagPopoverRef}
                    className={styles.appTagPopover}
                    role="group"
                    aria-label={t("settings.appRulesTagPickerLabel", { app: rule.exe })}
                  >
                    <div className={styles.appTagPopoverHead}>
                      <span>{t("settings.appRulesAutoTags")}</span>
                      <button
                        type="button"
                        className={styles.appTagPopoverClose}
                        aria-label={t("common.dismiss")}
                        title={t("common.dismiss")}
                        onClick={() => closeTagPopover(true)}
                      >
                        ✕
                      </button>
                    </div>
                    <div className={styles.appTagPopoverList}>
                      {tags.length === 0 ? (
                        <p className={styles.appTagPopoverEmpty}>{t("tags.popoverEmpty")}</p>
                      ) : (
                        tags.map((tag) => {
                          const checked = rule.autoTagIds.includes(tag.id);
                          return (
                            <button
                              key={tag.id}
                              type="button"
                              role="checkbox"
                              aria-checked={checked}
                              disabled={settingsBusy || tagBusy}
                              className={`${styles.appTagOption} ${checked ? styles.appTagOptionOn : ""}`}
                              onClick={() => void handleToggleTag(rule, tag.id)}
                            >
                              <span
                                className={`${styles.appTagCheck} ${checked ? styles.appTagCheckOn : ""}`}
                                aria-hidden="true"
                              >
                                {checked ? "✓" : ""}
                              </span>
                              <span
                                className={styles.appTagDot}
                                style={{ background: tag.color }}
                                aria-hidden="true"
                              />
                              <span className={styles.appTagOptionName}>{tag.name}</span>
                            </button>
                          );
                        })
                      )}
                    </div>
                    <div className={styles.appTagQuickAdd}>
                      <input
                        type="text"
                        maxLength={40}
                        value={newTagName}
                        disabled={settingsBusy || tagBusy}
                        placeholder={t("tags.quickAddPlaceholder")}
                        aria-label={t("tags.quickAddPlaceholder")}
                        onChange={(e) => setNewTagName(e.target.value)}
                        onKeyDown={(e) => {
                          if (isComposingKey(e.nativeEvent)) return;
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void handleCreateAndAssignTag(rule);
                          }
                        }}
                      />
                      <button
                        type="button"
                        disabled={settingsBusy || tagBusy || !newTagName.trim()}
                        onClick={() => void handleCreateAndAssignTag(rule)}
                      >
                        {t("common.add")}
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <div className={styles.rowControl}>
        <button
          ref={runningBtnRef}
          type="button"
          aria-expanded={pickerTab === "running"}
          aria-controls={pickerTab === "running" ? pickerId : undefined}
          className={pickerTab === "running" ? styles.pickerTriggerOn : ""}
          onClick={() => openPicker("running")}
        >
          {t("settings.excludedAppsPickRunning")}
        </button>
        <button
          ref={recentBtnRef}
          type="button"
          aria-expanded={pickerTab === "recent"}
          aria-controls={pickerTab === "recent" ? pickerId : undefined}
          className={pickerTab === "recent" ? styles.pickerTriggerOn : ""}
          onClick={() => openPicker("recent")}
        >
          {t("settings.excludedAppsPickRecent")}
        </button>
        <button ref={browseBtnRef} type="button" onClick={() => void handleBrowse()}>
          {t("settings.excludedAppsBrowse")}
        </button>
      </div>

      {pickerTab !== null && (
        <section
          ref={pickerPanelRef}
          id={pickerId}
          role="region"
          aria-labelledby={pickerTitleId}
          aria-busy={candidatesLoading}
          className={styles.pickerPanel}
        >
          <div className={styles.pickerHead}>
            <h4 id={pickerTitleId} className={styles.pickerTitle}>
              {t(pickerTab === "running" ? "settings.excludedAppsTabRunning" : "settings.excludedAppsTabRecent")}
            </h4>
            <div className={styles.pickerActions}>
              <button
                type="button"
                disabled={candidatesLoading}
                onClick={() => void loadCandidates()}
              >
                {t("common.refresh")}
              </button>
              <button
                ref={pickerCloseRef}
                type="button"
                onClick={() => closePicker(true)}
              >
                {t("common.dismiss")}
              </button>
            </div>
          </div>

          <div className={styles.pickerSearch}>
            <input
              ref={pickerSearchRef}
              type="search"
              value={pickerQuery}
              placeholder={t("settings.excludedAppsSearch")}
              aria-label={t("settings.excludedAppsSearch")}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => setPickerQuery(e.target.value)}
            />
            {pickerQuery && (
              <button
                type="button"
                className={styles.searchClear}
                title={t("settings.searchClear")}
                aria-label={t("settings.searchClear")}
                onClick={() => {
                  setPickerQuery("");
                  pickerSearchRef.current?.focus();
                }}
              >
                ✕
              </button>
            )}
          </div>

          {candidatesLoading && (
            <p className={styles.pickerStatus} role="status">
              {t("settings.excludedAppsLoading")}
            </p>
          )}

          {!candidatesLoading && candidatesError && (
            <div className={styles.pickerError} role="alert">
              <span>{candidatesError}</span>
              <button type="button" onClick={() => void loadCandidates()}>
                {t("common.retry")}
              </button>
            </div>
          )}

          {!candidatesLoading && !candidatesError && validItems.length === 0 && (
            <p className={styles.pickerStatus}>
              {t(pickerTab === "running" ? "settings.excludedAppsEmptyRunning" : "settings.excludedAppsEmptyRecent")}
            </p>
          )}

          {!candidatesLoading && !candidatesError && validItems.length > 0 && filteredItems.length === 0 && (
            <p className={styles.pickerStatus}>{t("common.noResults")}</p>
          )}

          {!candidatesLoading && !candidatesError && filteredItems.length > 0 && (
            <ul className={styles.candidateList}>
              {filteredItems.map((candidate) => {
                const existingRule = findAppRule(rules, candidate.exe);
                return (
                  <li key={candidate.exe.toLowerCase()}>
                    <button
                      type="button"
                      className={styles.candidateBtn}
                      disabled={existingRule !== null}
                      onClick={() => void selectCandidate(candidate.exe)}
                    >
                      <span className={styles.candidateInfo}>
                        <span className={styles.candidateName} title={candidate.name}>
                          {candidate.name}
                        </span>
                        <span className={styles.candidateExe} title={candidate.exe}>
                          {candidate.exe}
                        </span>
                      </span>
                      {existingRule ? (
                        <span className={styles.candidateBadge}>
                          ✓ {t(existingRule.exclude ? "settings.excludedAppsExcludedBadge" : "settings.appRulesAddedBadge")}
                        </span>
                      ) : (
                        <span className={styles.candidateAction}>+ {t("common.add")}</span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      <form
        className={styles.addApp}
        onSubmit={async (e) => {
          e.preventDefault();
          if (settingsBusy || submittingRef.current) return;
          const parsed = prepareManualExeInput(newApp);
          if (parsed.kind === "empty") return;
          if (parsed.kind === "invalid") {
            onInvalidInput();
            return;
          }
          submittingRef.current = true;
          try {
            const saved = await onAdd(parsed.exe);
            if (saved) setNewApp("");
          } finally {
            submittingRef.current = false;
          }
        }}
      >
        <input
          aria-label={t("settings.excludedApps")}
          value={newApp}
          placeholder={t("settings.excludedAppsPlaceholder")}
          onChange={(e) => setNewApp(e.target.value)}
        />
        <button type="submit">{t("common.add")}</button>
      </form>
    </>
  );
}
