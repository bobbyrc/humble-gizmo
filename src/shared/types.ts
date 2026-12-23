export type HumbleKey = {
  id: string;               // Humble's entitlement id
  libraryPath: string;      // the key's own page: /home/library/<id> or /home/library/group/<id>
  machineName: string | null; // Humble's contentId; null on group pages, which do not carry it
  name: string;
  keyTypeName: string;
  isSteam: boolean;
  revealedKey: string | null;
  isGift: boolean;          // given away through a gift link
  isExpired: boolean;
  redeemable: boolean;      // false: Humble will not reveal it, so never ask
  bundle?: string;          // the purchase it came from
};
export type Ownership = 'owned' | 'maybe' | 'not_owned';
export type OwnedData = { names: Map<number, string> };
export type Outcome = 'pending' | 'redeemed' | 'owned' | 'error';
export type KeyRecord = {
  id: string; name: string; steamAppId: number | null;
  revealedKey: string | null; outcome: Outcome; resultCode: number | null;
  runId: string; updatedAt: string; // ISO 8601
};
export type ReviewGroup = 'will_redeem' | 'maybe_owned' | 'owned' | 'failed_before' | 'done_before';
export type ReviewReason = 'duplicate' | 'unrevealed' | 'terminal_error' | 'retryable_error' | 'unavailable';
export type ReviewItem = {
  key: HumbleKey; group: ReviewGroup; ticked: boolean; tickable: boolean;
  reasons: ReviewReason[]; matchedName?: string;
};
export type RunEvent =
  | { type: 'key-start'; id: string }
  | { type: 'revealing'; id: string }
  | { type: 'key-done'; id: string; outcome: Exclude<Outcome, 'pending'>; code: number | null }
  | { type: 'rate-limited'; id: string; resumeAt: string; attempt: number }
  | { type: 'stopped'; reason: 'user' | 'steam-signed-out' | 'humble-signed-out' | 'error' }
  | { type: 'finished'; summary: RunSummary };
export type RunSummary = { redeemed: number; owned: number; errors: number; remaining: number };
export type Settings = {
  consentShown: boolean; autoUpdate: boolean;
  scheduleHours: number | null; keepInBackground: boolean; launchAtLogin: boolean;
};
export const DEFAULT_SETTINGS: Settings = {
  consentShown: false, autoUpdate: false, scheduleHours: null,
  keepInBackground: false, launchAtLogin: false,
};
export type Service = 'humble' | 'steam';
