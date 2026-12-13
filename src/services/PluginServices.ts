import type { App } from 'obsidian';
import type { AgentRunner } from '../agent/AgentRunner';
import type { EditorBridge } from '../editor/EditorBridge';
import type { ScopedAgentSettings } from '../settings';
import type { AnnotationService } from './AnnotationService';
import type { CursorService } from './CursorService';
import type { NoteAccess } from './NoteAccess';
import type { SessionManager } from './SessionManager';

/** Everything the UI needs from the plugin, without importing the plugin class. */
export interface PluginServices {
  /** The Obsidian app. */
  app: App;
  /** Returns the current settings. */
  settings: () => ScopedAgentSettings;
  /** Persists the settings and redraws editors. */
  saveSettings: () => Promise<void>;
  /** Session storage. */
  sessions: SessionManager;
  /** Agent runner. */
  runner: AgentRunner;
  /** Annotation service. */
  annotations: AnnotationService;
  /** Agent cursor. */
  cursor: CursorService;
  /** Note reader/writer. */
  notes: NoteAccess;
  /** Editor bridge (reveal, refresh). */
  bridge: EditorBridge;
  /** Opens the plugin's settings tab. */
  openSettings: () => void;
}
