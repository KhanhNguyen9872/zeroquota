export interface AccountRecord {
  email: string;
  hasMobileAuth: boolean;
  hasWebSession: boolean;
  isActive: boolean;
  totalUsed: number;
  totalAvailable: number;
  usedByGphotos: number;
  lastSyncedAt: number | null;
}

export interface StorageQuota {
  totalUsed: number;
  totalAvailable: number;
  usedByGphotos: number;
}

export interface ServiceQuotaItem {
  code: number;
  name: string;
  bytes: number;
  label: string;
  percent: number;
  colorHex: string;
  manageUrl: string | null;
}

export interface FamilyMemberQuota {
  name: string;
  email: string;
  bytes: number;
  label: string;
}

export interface GoogleOnePlan {
  planName: string;
  skuId: string;
  tierLabel: string;
  priceLabel: string | null;
  expiresAtSec: number | null;
  benefits: string[];
}

export interface QuotaDetails {
  accountEmail: string;
  ownerName: string | null;
  totalBytes: number;
  totalLabel: string;
  usedBytes: number;
  usedLabel: string;
  remainingBytes: number;
  remainingLabel: string;
  services: ServiceQuotaItem[];
  familyMembers: FamilyMemberQuota[];
  plan: GoogleOnePlan | null;
  source: string;
  fetchedAtMs: number;
}

export interface RichMediaDetails {
  mediaKey: string;
  dedupKey: string | null;
  filename: string;
  description: string;
  timestampMs: number;
  timezoneOffsetMs: number;
  uploadTimestampMs: number;
  sizeBytes: number;
  resWidth: number;
  resHeight: number;
  takesUpSpace: boolean | null;
  spaceTaken: number;
  isOriginalQuality: boolean | null;
  isVideo: boolean;
  durationMs: number;
  isFavorite: boolean;
  isArchived: boolean;
  cameraMake: string | null;
  cameraModel: string | null;
  focalLength: number | null;
  aperture: number | null;
  iso: number | null;
  exposureTime: string | null;
  uploadSource: string | null;
  locationName: string | null;
  albums: Array<{ albumKey: string; title: string }>;
  downloadUrl: string | null;
}

export interface PhotoRecord {
  accountEmail: string;
  mediaKey: string;
  dedupKey: string;
  filename: string;
  thumbUrl: string;
  resWidth: number;
  resHeight: number;
  timestampMs: number;
  timezoneOffsetMs: number;
  creationTimestampMs: number;
  sizeBytes: number;
  takesUpSpace: boolean | null;
  spaceTaken: number;
  isOriginalQuality: boolean | null;
  isArchived: boolean;
  isFavorite: boolean;
  isVideo: boolean;
  durationMs: number;
  isLivePhoto: boolean;
  isOwned: boolean;
  localPath?: string | null;
  sha1Hex: string | null;
  dhashHex: string | null;
  albums: string[];
}

export interface PhotoFilter {
  accountEmail?: string;
  mode?: "all" | "space_consuming" | "free" | "videos" | "favorites" | "archived" | "missing_exif";
  minSizeBytes?: number;
  maxSizeBytes?: number;
  search?: string;
  albumKey?: string;
  dateFromMs?: number;
  dateToMs?: number;
  dateField?: "taken" | "uploaded";
  mediaType?: "" | "photo" | "video" | "live";
  quality?: "" | "original" | "storage_saver";
  owned?: "" | "owned" | "shared";
  orientation?: "" | "landscape" | "portrait" | "square";
  fileExt?: string;
  minDurationMs?: number;
  maxDurationMs?: number;
  minWidth?: number;
  minHeight?: number;
  noAlbumOnly?: boolean;
  excludeArchived?: boolean;
  favoritesOnly?: boolean;
  sortBy?: "newest" | "oldest" | "largest" | "smallest" | "longest" | "recently_uploaded" | "name_asc";
  offset?: number;
  limit?: number;
}

export interface PhotoQueryResult {
  items: PhotoRecord[];
  total: number;
  totalSpaceConsuming: number;
  bytesSpaceConsuming: number;
}

export interface SaveEditedPhotoResult {
  mode: "copy" | "replace";
  filename: string;
  newMediaKey: string | null;
  trashedOriginal: boolean;
  restoredAlbums: number;
  restoredFavorite: boolean;
  restoredDescription: boolean;
}

export interface AlbumRecord {
  accountEmail: string;
  albumKey: string;
  title: string;
  thumbUrl: string;
  itemCount: number;
  isShared: boolean;
}

export interface UploadSummary {
  total: number;
  succeeded: number;
  failed: number;
  skipped: number;
  results: Array<{
    path: string;
    success: boolean;
    skipped: boolean;
    mediaKey?: string;
    error?: string;
  }>;
}

export interface ReclaimJobRecord {
  id: string;
  accountEmail: string;
  name: string;
  status: string;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  bytesReclaimed: number;
  createdAt: number;
  updatedAt: number;
}

export type ReclaimPowerAction = "none" | "sleep" | "shutdown" | "restart";
export type ReclaimPowerScope = "this_job" | "all_jobs";

export interface ReclaimPowerConfig {
  action: ReclaimPowerAction;
  scope: ReclaimPowerScope;
  countdownSecs: number | null;
  triggerJobId: string | null;
}

export interface ReclaimPowerCountdownEvent {
  action: ReclaimPowerAction;
  scope: ReclaimPowerScope;
  jobId?: string;
  remainingSecs: number;
  cancelled: boolean;
  executing: boolean;
  error?: string;
}

export interface ReclaimItemRecord {
  id: number;
  jobId: string;
  mediaKey: string;
  dedupKey: string;
  filename: string;
  timestampMs: number;
  timezoneOffsetMs: number;
  sizeBytes: number;
  albumKeys: string[];
  isVideo: boolean;
  isFavorite: boolean;
  isArchived: boolean;
  isLocked?: boolean;
  description: string;
  localPath: string | null;
  localSha1: string | null;
  state: string;
  newMediaKey: string | null;
  error: string | null;
  updatedAt: number;
}

export interface SyncFolderRecord {
  id: string;
  accountEmail: string;
  folderPath: string;
  enabled: boolean;
  recursive: boolean;
  createAlbum: boolean;
  deleteAfterUpload: boolean;
  excludeGlobs: string;
  lastScanAt: number | null;
}

export interface SyncHistoryRecord {
  id: number;
  accountEmail: string;
  folderId: string;
  filePath: string;
  sha1Hex: string;
  status: string;
  mediaKey: string | null;
  error: string | null;
  uploadedAt: number;
}

export interface TakeoutRunRecord {
  id: string;
  accountEmail: string;
  sourcePath: string;
  status: string;
  totalMedia: number;
  mpSkipped: number;
  dupesSkipped: number;
  keptOriginalExif: number;
  exifInjected: number;
  uploaded: number;
  failed: number;
  createdAt: number;
}

export interface TakeoutProgressEvent {
  runId: string;
  phase: "indexing" | "scanning" | "staging" | "exif" | "uploading" | "done" | string;
  processed: number;
  total: number;
  percent: number;
  message: string;
}

export interface TakeoutReport {
  runId: string;
  totalMedia: number;
  mpSidecarsSkipped: number;
  intraArchiveDupes: number;
  crossDbDupes: number;
  stagedCount: number;
  keptOriginalExif: number;
  exifInjectedFromJson: number;
  exifInjectedFromFilename: number;
  exifErrors: number;
  uploaded: number;
  skippedCloud: number;
  failed: number;
  stagingDir: string;
}

export interface ReclaimProgressEvent {
  jobId: string;
  status: string;
  itemId: number | null;
  filename: string | null;
  isVideo: boolean;
  step: string;
  itemPercent: number;
  downloadedBytes: number;
  totalBytes: number | null;
  completed: number;
  failed: number;
  total: number;
  message: string;
}

export interface UploadQueueItem {
  id: string;
  accountEmail: string;
  path: string;
  filename: string;
  isVideo: boolean;
  sizeBytes: number;
  source: string;
  album: string | null;
  folderId: string | null;
  lockAfterUpload?: boolean;
  status: string;
  progressPct: number;
  error: string | null;
  updatedAt: number;
}

export interface UploadQueueSnapshot {
  status: string;
  total: number;
  completed: number;
  skipped: number;
  failed: number;
  currentId: string | null;
  items: UploadQueueItem[];
}

export interface AppSettings {
  uploadThreads: number;
  reclaimThreads?: number;
  reclaimAutoEmptyTrash?: boolean;
  downloadLimitKbps?: number;
  uploadLimitKbps?: number;
  proxyUrl: string;
  exiftoolPath: string;
  useQuota: boolean;
  storageSaver: boolean;
  recursiveUpload: boolean;
  forceUpload: boolean;
  pairLivePhotos: boolean;
  skipIncompleteLivePhotos: boolean;
  updateExistingToLivePhotos: boolean;
  disableUnsupportedFilter: boolean;
  dateFromFilename: boolean;
  deleteFromHost: boolean;
  defaultTimezoneOffsetHours: number;
  defaultTimezoneName?: string;
  webEnabled: boolean;
  webHost: string;
  webPort: number;
  webToken: string;
  webTunnelEnabled?: boolean;
  webTunnelProvider?: string;
  webPublicUrl?: string;
  autoSyncEnabled: boolean;
  autoStartEnabled: boolean;
  osNotificationsEnabled?: boolean;
  lockedFolderAutoLockSecs?: number;
  lockedFolderProtectEnabled?: boolean;
  autoCheckUpdates: boolean;
  skippedUpdateVersion?: string;
  theme: "light" | "dark" | "auto";
  language: "en" | "vi";
  cacheDir: string;
  cacheMaxSizeMb: number;
  frontendDistDir: string;
}

export interface AccountCacheStats {
  email: string;
  isLegacy: boolean;
  isActive: boolean;
  totalFiles: number;
  totalBytes: number;
  thumbsFiles: number;
  thumbsBytes: number;
  mediaFiles: number;
  mediaBytes: number;
  metadataFiles: number;
  metadataBytes: number;
}

export interface CacheStats {
  path: string;
  defaultPath: string;
  maxSizeMb: number;
  totalFiles: number;
  totalBytes: number;
  thumbsFiles: number;
  thumbsBytes: number;
  mediaFiles: number;
  mediaBytes: number;
  metadataFiles: number;
  metadataBytes: number;
  accounts?: AccountCacheStats[];
  files: number;
  bytes: number;
}

export interface TunnelStatus {
  status: "stopped" | "installing" | "starting" | "verifying" | "running" | "error";
  provider?: string | null;
  publicUrl: string | null;
  error: string | null;
  installed: boolean;
  binaryPath: string | null;
  targetUrl: string | null;
}

export interface ToolsStatus {
  appVersion?: string;
  exiftoolPath: string | null;
  exiftoolVersion: string | null;
  gotohpPath: string | null;
  syncRunning: boolean;
  dataDir: string;
  lanIps?: string[];
  hostname?: string;
}

export interface UpdateInfo {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  tagName: string;
  releaseName: string;
  changelog: string;
  publishedAt: string | null;
  releaseUrl: string;
  assetName: string | null;
  assetUrl: string | null;
  assetSize: number | null;
  platform: string;
}

export interface UpdateProgress {
  stage: string;
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  filePath: string | null;
  message: string | null;
}

export interface UpdateCheckState {
  status: "idle" | "checking" | "up_to_date" | "available" | "error";
  checkedAtMs: number | null;
  error?: string;
}

export interface AccountImportReport {
  imported: string[];
  failed: string[];
}

export interface ErrorDeviceInfo {
  appVersion: string;
  os: string;
  arch: string;
  timestampUtc: string;
  logPath: string;
  repoUrl: string;
}

export interface ErrorReportResult {
  logPath: string;
  issueUrl: string;
  markdownReport: string;
  deviceInfo: ErrorDeviceInfo;
}

export interface CloudMediaItem {
  mediaKey: string;
  timestamp: number | null;
  timezoneOffset: number | null;
  creationTimestamp: number | null;
  dedupKey: string | null;
  thumb: string | null;
  resWidth: number | null;
  resHeight: number | null;
  isArchived: boolean | null;
  isFavorite: boolean | null;
  duration: number | null;
  isLivePhoto: boolean | null;
  isOwned: boolean | null;
  fileName?: string | null;
  descriptionFull?: string | null;
  size?: number | null;
  takesUpSpace?: boolean | null;
  spaceTaken?: number | null;
  isOriginalQuality?: boolean | null;
}

export interface TrashPageResult {
  items: CloudMediaItem[];
  nextPageId: string | null;
}

export interface LockedFolderPageResult {
  items: CloudMediaItem[];
  nextPageId: string | null;
}

export interface LockedFolderAccessStatus {
  requiresPassword: boolean;
  unlocked: boolean;
  autoLockSecs: number;
  away: boolean;
  remainingAwaySecs: number | null;
}

export interface LockedFolderCacheSnapshot {
  items: CloudMediaItem[];
  totalCount: number;
  spaceConsumingCount: number;
  spaceConsumingBytes: number;
  quotaMetadataAvailable: boolean;
  checkedCount?: number;
  pendingRelockCount?: number;
  syncedAtMs: number;
  fromCache: boolean;
}

export interface TrashCacheSnapshot {
  items: CloudMediaItem[];
  totalCount: number;
  nextPageId: string | null;
  syncedAtMs: number;
  fromCache: boolean;
}

export interface LockedSyncProgress {
  phase: "pages" | "enriching" | string;
  pages: number;
  items: number;
  enriched: number;
  total: number;
}

export interface LockedQuotaProbeProgress {
  phase: "unlocking" | "checking" | "relocking" | "progress" | "refreshing" | "error" | string;
  checked: number;
  matched: number;
  skipped?: number;
  total: number;
  batchSize?: number;
  spaceConsumingCount?: number;
  spaceConsumingBytes?: number;
  pendingRelockCount?: number;
  error?: string;
}

export interface LockedQuotaProbeResult {
  snapshot: LockedFolderCacheSnapshot;
  checked: number;
  matched: number;
  totalToCheck: number;
  stopped: boolean;
  pendingRelockCount: number;
  warning?: string | null;
}

export interface PendingRelockResult {
  relocked: number;
  remaining: number;
  error?: string | null;
}

export interface ReclaimStagingStats {
  jobId: string;
  files: number;
  bytes: number;
  dirPath: string;
}

export interface ActiveReclaimSummary {
  jobId: string;
  status: string;
  step: string;
  completed: number;
  failed: number;
  total: number;
}

export interface LiveActivity {
  librarySyncing: boolean;
  librarySyncLabel: string;
  uploadQueue: UploadQueueSnapshot;
  activeReclaim: ActiveReclaimSummary | null;
}

export interface AccountHealthStatus {
  email: string;
  status:
    | "ok"
    | "session_expired"
    | "rapt_required"
    | "account_locked"
    | "account_disabled"
    | "account_blocked"
    | "service_unavailable"
    | "missing_auth"
    | "offline"
    | string;
  message: string;
  httpStatus: number | null;
  needsFullOauth: boolean;
  checkedAtMs: number;
}

export interface AuthRequiredEvent {
  email: string;
  status: string;
  httpStatus: number | null;
  message: string;
  needsFullOauth: boolean;
}

export interface DuplicateGroup {
  id: string;
  reason: "exact_hash" | "same_file_size" | "same_resolution_time" | string;
  items: PhotoRecord[];
  reclaimableBytes: number;
  recommendedKeepKey: string;
}

export interface DuplicateScanResult {
  groups: DuplicateGroup[];
  totalDuplicateItems: number;
  totalWastedBytes: number;
  scannedItems: number;
}

export interface UndecryptableItem {
  kind: "database" | "credentials" | "web_sessions" | "cache" | string;
  label: string;
  path: string;
  count: number;
  sizeBytes: number;
  error: string;
}

export interface VaultRecoveryState {
  pending: boolean;
  keyRegenerated: boolean;
  reason: string;
  items: UndecryptableItem[];
}

export interface DiscardRecoveryResult {
  discardedFiles: number;
  discardedBytes: number;
  status: VaultStatus;
}

export interface VaultStatus {
  initialized: boolean;
  enabled?: boolean;
  mode: "basic" | "password" | "disabled" | string;
  locked: boolean;
  hasPassword: boolean;
  cipher: string;
  kdf: string;
  createdAtMs: number;
  maxFailedAttempts?: number;
  cooldownAfterAttempts?: number;
  cooldownSeconds?: number;
  failedAttempts?: number;
  remainingAttempts?: number | null;
  cooldownUntilMs?: number;
  cooldownRemainingSecs?: number;
  webUnlockDisabled?: boolean;
  webFailedAttempts?: number;
  webRemainingAttempts?: number | null;
  webCooldownUntilMs?: number;
  webCooldownRemainingSecs?: number;
  webUnlockBlocked?: boolean;
  autoResetTriggered?: boolean;
  recovery?: VaultRecoveryState;
}

export interface VaultMigrationStatus {
  active: boolean;
  direction?: "encrypt" | "decrypt" | string;
  phase: "idle" | "encrypting" | "decrypting" | "done" | string;
  processedFiles: number;
  totalFiles: number;
  processedBytes: number;
  totalBytes: number;
  percent: number;
}

export interface AppResourceMetrics {
  cpuPercent: number;
  memoryBytes: number;
  backendMemoryBytes: number;
  webviewMemoryBytes: number;
  processCount: number;
  netRxBytesPerSec?: number;
  netTxBytesPerSec?: number;
}

export interface SidebarBadgeCounts {
  lockedCount: number;
  lockedHasMore: boolean;
  lockedSpaceCount: number;
  lockedSpaceBytes: number;
  lockedSyncedAtMs: number;
  trashCount: number;
  trashHasMore: boolean;
  trashSyncedAtMs: number;
}

export interface ConnectedWebClient {
  id: string;
  deviceName: string;
  deviceType: "mobile" | "tablet" | "desktop" | string;
  browser: string;
  os: string;
  ip: string;
  clientMode: "pwa" | "web" | string;
  viaTunnel: boolean;
  connected: boolean;
  activeSockets: number;
  firstConnectedAt: number;
  lastSeenAt: number;
  requests: number;
  blocked?: boolean;
}

export interface WebClientsSnapshot {
  clients: ConnectedWebClient[];
  activeCount: number;
  serverTimeMs: number;
}

export type ShareProvider =
  | "litterbox"
  | "catbox"
  | "temp_sh"
  | "tmpfiles"
  | "uguu"
  | "pomf"
  | "quax";
export type ShareExpiry = "1h" | "6h" | "12h" | "24h" | "48h" | "72h" | "never" | "default";

export interface ShareUploadResult {
  url: string;
  provider: string;
  providerId: ShareProvider | string;
  expiry: string;
  sizeBytes: number;
  filename: string;
}

export interface ShareProgressEvent {
  jobId: string;
  phase: "downloading" | "uploading" | "done" | string;
  sentBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
  provider: string;
  filename: string;
}

export type PageId =
  | "photos"
  | "albums"
  | "trash"
  | "locked"
  | "duplicates"
  | "reclaimer"
  | "sync"
  | "takeout"
  | "accounts"
  | "settings";
