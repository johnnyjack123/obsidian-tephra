import type { App } from 'obsidian';
import type { AgentRunner } from '../agent/AgentRunner';
import type { EditorBridge } from '../editor/EditorBridge';
import type { TephraSettings } from '../settings';
import type { Session } from '../types';
import type { AnnotationService } from './AnnotationService';
import type { CursorService } from './CursorService';
import type { DraftStore } from './DraftStore';
import type { EndpointApprovals } from './EndpointApprovals';
import type { FlashcardService } from './FlashcardService';
import type { ModelCatalog } from './ModelCatalog';
import type { ModelLists } from './ModelLists';
import type { NoteAccess } from './NoteAccess';
import type { ReferenceStore } from './ReferenceStore';
import type { SessionManager } from './SessionManager';

/** Everything the UI needs from the plugin, without importing the plugin class. */
export interface PluginServices {
  /** The Obsidian app. */
  app: App;
  /** Returns the current settings. */
  settings: () => TephraSettings;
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
  /** Passages attached to the message being written. */
  references: ReferenceStore;
  /** Unsent text of the message box, per chat. */
  drafts: DraftStore;
  /** models.dev lookup of context windows and list prices. */
  catalog: ModelCatalog;
  /** Model lists of the endpoints, for the model picker. */
  models: ModelLists;
  /** Flashcard decks per note and the explanation check. */
  flashcards: FlashcardService;
  /** Model endpoints entered or confirmed on this device. */
  endpoints: EndpointApprovals;
  /**
   * Puts a model at the top of the recently used models.
   *
   * @param profileId - Profile the model belongs to.
   * @param model - Model id ('' for the profile's single model).
   */
  rememberModel: (profileId: string, model: string) => void;
  /** Opens the plugin's settings tab. */
  openSettings: () => void;
  /**
   * Tells why web research would not work for a session (or a new chat when
   * `null`): no search backend, missing key, ... Providers with built-in web
   * tools never report a problem.
   */
  webStatus: (session: Session | null) => string | null;
}
