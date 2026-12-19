/**
 * Device-local approval of model endpoints. The plugin settings live in the
 * vault (`data.json`) and can change without the user's doing on this
 * device: through sync, a shared vault or another program. A changed address
 * would receive every shared note and the API key stored on this device, so
 * an endpoint is only used once it was entered or confirmed on this device.
 */

/** What identifies where requests of a profile go and which stored key they carry. */
export interface EndpointFields {
  /** Profile id. */
  id: string;
  /** Protocol family. */
  kind: string;
  /** Base URL. */
  baseUrl: string;
  /** Name of the secret holding the API key. */
  apiKeySecret: string;
}

/**
 * Fingerprint of a profile's endpoint: changes when the address, the
 * protocol or the key it uses change, not when the name or model change.
 *
 * @param profile - A model profile.
 * @returns A stable string.
 */
export function endpointFingerprint(profile: EndpointFields): string {
  const url = profile.baseUrl.trim().replace(/\/+$/, '').toLowerCase();
  return [profile.id, profile.kind, url, profile.apiKeySecret].join('\n');
}

/**
 * Parses the stored approvals.
 *
 * @param stored - Value from the device's local storage.
 * @returns The approved fingerprints, or `null` if nothing usable was stored (first run).
 */
export function parseApprovals(stored: unknown): Set<string> | null {
  if (!Array.isArray(stored)) {
    return null;
  }
  return new Set(stored.filter((value): value is string => typeof value === 'string'));
}

/**
 * Records a profile's current endpoint as approved and forgets the values it
 * had before (typing an address approves every keystroke otherwise, and an
 * old value synced back in should be confirmed again).
 *
 * @param approved - The approved fingerprints; changed in place.
 * @param profile - The profile as it is now.
 * @returns `true` if the set changed.
 */
export function approveEndpoint(approved: Set<string>, profile: EndpointFields): boolean {
  const fingerprint = endpointFingerprint(profile);
  const prefix = `${profile.id}\n`;
  let changed = false;
  for (const value of [...approved]) {
    if (value.startsWith(prefix) && value !== fingerprint) {
      approved.delete(value);
      changed = true;
    }
  }
  if (!approved.has(fingerprint)) {
    approved.add(fingerprint);
    changed = true;
  }
  return changed;
}
