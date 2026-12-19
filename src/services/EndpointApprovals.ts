import type { App } from 'obsidian';
import { approveEndpoint, endpointFingerprint, parseApprovals, type EndpointFields } from '../core/endpoints';

const STORAGE_KEY = 'scoped-agent-approved-endpoints';

/**
 * Remembers on this device which model endpoints the user entered or
 * confirmed here (see `core/endpoints`). Stored in Obsidian's local storage
 * for this vault, which is not synced and not part of the vault's files.
 */
export class EndpointApprovals {
  private approved = new Set<string>();

  /**
   * @param app - The Obsidian app.
   */
  constructor(private readonly app: App) {}

  /**
   * Loads the approvals. On the first run with this check, the profiles that
   * are configured now are approved, so updating the plugin changes nothing.
   *
   * @param profiles - The configured profiles.
   */
  load(profiles: EndpointFields[]): void {
    const stored = parseApprovals(this.app.loadLocalStorage(STORAGE_KEY));
    if (stored) {
      this.approved = stored;
      return;
    }
    this.approved = new Set(profiles.map(endpointFingerprint));
    this.save();
  }

  /**
   * Tells whether a profile's endpoint was entered or confirmed on this device.
   *
   * @param profile - A model profile.
   * @returns `true` if requests may be sent.
   */
  isApproved(profile: EndpointFields): boolean {
    return this.approved.has(endpointFingerprint(profile));
  }

  /**
   * Approves a profile's current endpoint (the user edited or confirmed it on this device).
   *
   * @param profile - A model profile.
   */
  approve(profile: EndpointFields): void {
    if (approveEndpoint(this.approved, profile)) {
      this.save();
    }
  }

  private save(): void {
    this.app.saveLocalStorage(STORAGE_KEY, [...this.approved]);
  }
}
