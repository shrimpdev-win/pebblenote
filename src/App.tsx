import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { lazy, Suspense } from "react";
import { useTheme } from "./lib/theme";

// Each window loads its own UI; note windows do not parse the clipboard gallery.
const Flyout = lazy(() => import("./flyout/Flyout"));
const TagPanel = lazy(() => import("./flyout/TagPanel"));
const BulkPanel = lazy(() => import("./flyout/BulkPanel"));
const Note = lazy(() => import("./note/Note"));
const NotePanel = lazy(() => import("./note/NotePanel"));
const Library = lazy(() => import("./library/Library"));
const Settings = lazy(() => import("./settings/Settings"));
const Welcome = lazy(() => import("./welcome/Welcome"));

function View({ label, themeVersion }: { label: string; themeVersion: number }) {
  if (label === "flyout") return <Flyout />;
  if (label === "tagpanel") return <TagPanel themeVersion={themeVersion} />;
  if (label === "bulkpanel") return <BulkPanel themeVersion={themeVersion} />;
  if (label === "library") return <Library />;
  if (label === "settings") return <Settings />;
  if (label === "welcome") return <Welcome />;
  const note = /^note-(\d+)$/.exec(label);
  if (note) return <Note id={Number(note[1])} themeVersion={themeVersion} />;
  const panel = /^notepanel-(\d+)$/.exec(label);
  if (panel) return <NotePanel id={Number(panel[1])} themeVersion={themeVersion} />;
  return null;
}

// One bundle serves every window; the root view is picked by window label (PRD §6.2).
export default function App() {
  const themeVersion = useTheme();
  return (
    <Suspense fallback={null}>
      <View label={getCurrentWebviewWindow().label} themeVersion={themeVersion} />
    </Suspense>
  );
}
