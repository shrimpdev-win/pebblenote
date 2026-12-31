import appIcon from "../assets/app-icon.png";
import { useT } from "../i18n";
import { Icon } from "../lib/Icon";
import styles from "./DeskScene.module.css";

/**
 * What the app looks like at work: a note on the desktop and the clipboard window above its
 * taskbar icon. Drawn with the theme's own tokens, so it matches the windows it announces.
 * The text around it says the same thing, so it is hidden from screen readers.
 */
export function DeskScene() {
  const t = useT();
  return (
    <div className={styles.scene} aria-hidden="true">
      <div className={styles.note}>
        <strong>{t("welcome.sample.noteTitle")}</strong>
        <span className={styles.done}><i><Icon name="check" size={10} /></i>{t("welcome.sample.done")}</span>
        <span><i />{t("welcome.sample.todo")}</span>
      </div>
      <div className={styles.window}>
        <div className={styles.title}>{t("flyout.title")}<Icon name="close" size={12} /></div>
        <span className={styles.selected}><Icon name="text" size={14} /><b>{t("welcome.sample.clip")}</b></span>
        <span><Icon name="link" size={14} /><b>https://www.example.com/roadmap</b></span>
        <span><Icon name="image" size={14} /><b>{t("clip.kind.image")} · 1200×800</b></span>
      </div>
      <div className={styles.taskbar}>
        <Icon name="chevronDown" size={14} />
        <img src={appIcon} alt="" width={20} height={20} draggable={false} />
      </div>
    </div>
  );
}
