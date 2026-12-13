import type { Extension } from '@codemirror/state';
import { ViewPlugin, type EditorView, type PluginValue, type ViewUpdate } from '@codemirror/view';
import { editorInfoField } from 'obsidian';
import { foreignAccessPanel, type AccessPanelActions } from './accessPanel';
import { agentCursorLayer, annotationDecorations } from './decorations';
import type { EditorBridge } from './EditorBridge';
import { selectionAskButton, type SelectionButtonOptions } from './selectionButton';
import { annotationLayerField } from './state';
import type { EditorActions } from './widgets';

/**
 * Returns the vault path of the note an editor shows.
 *
 * @param view - The editor.
 * @returns Vault path, or `null` for editors without a file.
 */
export function pathOf(view: EditorView): string | null {
  const info = view.state.field(editorInfoField, false);
  return info?.file?.path ?? null;
}

/**
 * Builds the editor extension: the annotation state, decorations, the agent
 * cursor layer, the "Ask" button at selections, the banner for access from
 * other sessions and a plugin that keeps each editor registered with the
 * bridge (including when Obsidian reuses an editor for a different note).
 *
 * @param bridge - The editor bridge.
 * @param actions - Callbacks for widget buttons.
 * @param selection - Options of the "Ask" button at text selections.
 * @param access - Callbacks of the access banner.
 * @returns Extensions to register with `registerEditorExtension`.
 */
export function buildEditorExtension(bridge: EditorBridge, actions: EditorActions, selection: SelectionButtonOptions, access: AccessPanelActions): Extension[] {
  const sync = ViewPlugin.fromClass(
    class implements PluginValue {
      private path: string | null;

      constructor(private readonly view: EditorView) {
        this.path = pathOf(view);
        bridge.attach(view, this.path);
      }

      update(update: ViewUpdate): void {
        const path = pathOf(update.view);
        if (path !== this.path) {
          bridge.detach(this.view);
          this.path = path;
          bridge.attach(this.view, path);
          return;
        }
        if (update.state.field(annotationLayerField).needsReanchor) {
          bridge.requestRefresh(this.view, true);
        } else if (update.docChanged) {
          bridge.schedulePositionReport(this.view);
        }
      }

      destroy(): void {
        bridge.detach(this.view);
      }
    },
  );
  return [annotationLayerField, annotationDecorations(actions), agentCursorLayer(), selectionAskButton(selection), foreignAccessPanel(access), sync];
}
