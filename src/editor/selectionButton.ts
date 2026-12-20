import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, showTooltip, type PluginValue, type Tooltip, type ViewUpdate } from '@codemirror/view';
import { setIcon } from 'obsidian';
import { t } from '../i18n';
import { windowOf } from '../ui/dom';

/** Options for {@link selectionAskButton}. */
export interface SelectionButtonOptions {
  /** Whether the button may appear in this editor (setting on and note linked to a chat). */
  enabled: (view: EditorView) => boolean;
  /** Called when the user clicks the button for the current selection. */
  onAsk: (view: EditorView, from: number, to: number) => void;
}

interface AskTarget {
  from: number;
  to: number;
  head: number;
}

const setAskTarget = StateEffect.define<AskTarget | null>();

/** Delay after the selection settles before the button appears, in milliseconds. */
const SETTLE_MS = 280;

const askTargetField = StateField.define<AskTarget | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setAskTarget)) {
        return effect.value;
      }
    }
    // Hide while the user is still selecting or typing.
    if (tr.selection || tr.docChanged) {
      return null;
    }
    return value;
  },
});

/**
 * Shows a small "Ask" button next to a text selection. Clicking it attaches
 * the selected passage to the chat so the user can ask the agent about it.
 * The button only appears once the selection has settled (not while dragging)
 * and never moves the editor focus.
 *
 * @param options - Settings switch and click handler.
 * @returns The CodeMirror extension.
 */
export function selectionAskButton(options: SelectionButtonOptions): Extension {
  const tooltips = showTooltip.computeN([askTargetField], (state) => {
    const target = state.field(askTargetField);
    if (!target) {
      return [];
    }
    const tooltip: Tooltip = {
      pos: target.head,
      // Selecting backwards puts the head at the start: show the button above it.
      above: target.head === target.from,
      strictSide: false,
      arrow: false,
      create: (view) => {
        const dom = createDiv({ cls: 'tephra-ask-tooltip' });
        const button = dom.createEl('button', {
          cls: 'tephra-ask-btn',
          attr: { type: 'button', 'aria-label': t('selection.aria'), title: t('selection.title') },
        });
        setIcon(button.createSpan({ cls: 'tephra-ask-btn__icon' }), 'bot');
        button.createSpan({ cls: 'tephra-ask-btn__label', text: t('selection.label') });
        // Keep the editor selection and focus when the button is pressed.
        button.addEventListener('mousedown', (event) => event.preventDefault());
        button.addEventListener('click', (event) => {
          event.preventDefault();
          const current = view.state.field(askTargetField);
          if (current) {
            options.onAsk(view, current.from, current.to);
          }
          view.dispatch({ effects: setAskTarget.of(null) });
        });
        return { dom };
      },
    };
    return [tooltip];
  });

  const watcher = ViewPlugin.fromClass(
    class implements PluginValue {
      private pointerDown = false;
      private timer: number | null = null;
      private readonly onPointerUp = (): void => {
        if (this.pointerDown) {
          this.pointerDown = false;
          this.schedule();
        }
      };

      constructor(private readonly view: EditorView) {
        window.addEventListener('pointerup', this.onPointerUp, true);
      }

      update(update: ViewUpdate): void {
        if (update.selectionSet || update.docChanged) {
          this.schedule();
        }
        if (update.focusChanged && !update.view.hasFocus) {
          this.clearTimer();
          this.dispatchLater(null);
        }
      }

      pointerDownHandler(event: PointerEvent): void {
        // Presses on the button itself must not count as a new selection gesture.
        const target = event.target;
        if (target instanceof windowOf(this.view.dom).Element && target.closest('.tephra-ask-tooltip')) {
          return;
        }
        this.pointerDown = true;
        this.clearTimer();
      }

      destroy(): void {
        window.removeEventListener('pointerup', this.onPointerUp, true);
        this.clearTimer();
      }

      private schedule(): void {
        this.clearTimer();
        if (!options.enabled(this.view) || this.pointerDown) {
          return;
        }
        this.timer = window.setTimeout(() => {
          this.timer = null;
          if (this.pointerDown || !this.view.dom.isConnected || !this.view.hasFocus) {
            return;
          }
          const selection = this.view.state.selection.main;
          if (selection.empty || this.view.state.sliceDoc(selection.from, selection.to).trim().length === 0) {
            return;
          }
          this.view.dispatch({ effects: setAskTarget.of({ from: selection.from, to: selection.to, head: selection.head }) });
        }, SETTLE_MS);
      }

      private dispatchLater(target: AskTarget | null): void {
        // Never dispatch during an update cycle.
        window.setTimeout(() => {
          if (this.view.dom.isConnected && this.view.state.field(askTargetField, false) !== target) {
            this.view.dispatch({ effects: setAskTarget.of(target) });
          }
        }, 0);
      }

      private clearTimer(): void {
        if (this.timer !== null) {
          window.clearTimeout(this.timer);
          this.timer = null;
        }
      }
    },
    {
      eventHandlers: {
        pointerdown(event) {
          this.pointerDownHandler(event);
        },
      },
    },
  );

  return [askTargetField, tooltips, watcher];
}
