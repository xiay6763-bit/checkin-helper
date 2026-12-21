export type CheckinStatus =
  | 'idle'
  | 'running'
  | 'success'
  | 'already'
  | 'login'
  | 'challenge'
  | 'network'
  | 'error'
  | 'unknown'
  | 'unsupported'
  | 'rateLimited'
  | 'blocked';

export type CheckinMode = 'profile' | 'api' | 'relogin';
export type ThemeMode = 'system' | 'light' | 'dark';
export type BrowserPreference = 'chrome' | 'edge';
export type BrowserId = 'chrome' | 'edge';

export interface SitePolicy {
  readonly id: 'anyrouter' | 'agentrouter' | 'custom';
  readonly name: string;
  readonly defaultMode: CheckinMode;
  readonly forcedMode: CheckinMode | null;
  readonly checkinEndpoint: string | null;
  readonly usesProfileCheckin: boolean;
  readonly usesApiSession: boolean;
  readonly usesLoginReward: boolean;
  readonly supportsPasswordLogin: boolean;
  readonly openPath: string;
  readonly fallbackProbePath: string | null;
  readonly reusesPageForRelogin: boolean;
  readonly queueTiming: {
    readonly minIntervalMs: number;
    readonly lightIntervalMs?: number;
    readonly intervalFrom: 'start' | 'finish';
    readonly adaptive?: {
      readonly stepsMs: readonly number[];
      readonly minFloorMs: number;
      readonly maxCeilingMs: number;
      readonly penaltyMs: number;
      readonly maxOffsetMs: number;
      readonly minOffsetMs: number;
      readonly recoveryStepMs: number;
      readonly windowResetMs: number;
      readonly jitterRatio: number;
    };
  } | null;
  readonly consoleRoute: RegExp;
  readonly secondaryConsoleRoute: RegExp | null;
}

export interface Settings {
  proxyMode: 'system' | 'custom';
  proxyServer: string;
  dailyEnabled: boolean;
  dailyTime: string;
  startupEnabled: boolean;
  notificationsEnabled: boolean;
  autoLaunchEnabled: boolean;
  theme: ThemeMode;
  browser: BrowserPreference;
}

export interface Account {
  id: string;
  name: string;
  siteUrl: string;
  checkinMode?: CheckinMode;
  browser: BrowserId;
  status: CheckinStatus;
  message: string;
  siteUserId?: number;
  username?: string;
  loginProvider?: 'linuxdo' | 'github';
  balance?: number;
  balanceUpdatedAt?: string;
  lastSuccessDay?: string;
  lastDailyDay?: string;
  lastReloginDay?: string;
  lastAttempt?: string;
  pendingRelogin?: boolean;
  uncertainSubmission?: boolean;
  profileLoginRequired?: boolean;
  verificationRequired?: boolean;
  verificationEndpoint?: string;
}

export interface LogEntry {
  id: string;
  accountId: string;
  name: string;
  siteUrl?: string;
  status: CheckinStatus;
  message: string;
  at: string;
  operation: 'checkin' | 'open';
}

export interface AppState {
  version: number;
  settings: Settings;
  accounts: Account[];
  logs: LogEntry[];
  siteProtection: Record<string, { cooldownUntil: number; autoPausedDay: string }>;
  sitePacing?: Record<string, { offsetMs: number }>;
}
