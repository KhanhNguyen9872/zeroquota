import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export type Language = "en" | "vi";
export type ThemeMode = "light" | "dark";

const THEME_KEY = "zq_theme";
const LANG_KEY = "zq_lang";

export function getCurrentLang(): Language {
  try {
    return localStorage.getItem(LANG_KEY) === "vi" ? "vi" : "en";
  } catch {
    return "en";
  }
}

export function getCurrentTheme(): ThemeMode {
  try {
    return localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

const EN = {
  // Common
  "common.cancel": "Cancel",
  "common.confirm": "Confirm",
  "common.no": "No",
  "common.save": "Save",
  "common.saved": "Saved.",
  "common.clear": "Clear",
  "common.close": "Close",
  "common.refresh": "Refresh",
  "common.copy": "Copy",
  "common.copied": "Copied!",
  "common.retry": "Retry",
  "common.create": "Create",
  "common.browse": "Browse",
  "common.on": "On",
  "common.off": "Off",
  "common.idle": "Idle",
  "common.online": "Online",
  "common.open": "Open",
  "common.select": "Select",
  "common.deselect": "Deselect",
  "common.edit": "Edit",
  "common.unknown": "Unknown",

  // Sidebar
  "nav.photos": "Photos",
  "nav.albums": "Albums",
  "nav.reclaimer": "Quota Reclaimer",
  "nav.sync": "Auto-Sync & Upload",
  "nav.takeout": "Smart Takeout",
  "nav.accounts": "Accounts",
  "nav.settings": "Settings",
  "sidebar.subtitle": "Google Photos Client",
  "sidebar.autoSync": "Auto-Sync",
  "sidebar.watching": "Watching",
  "sidebar.webUi": "WebUI",

  // TopBar
  "topbar.openMenu": "Open menu",
  "topbar.noAccount": "No account connected",
  "topbar.quotaTooltip": "Click to view storage breakdown & Google One plan",
  "topbar.syncLibrary": "Sync Library",
  "topbar.syncing": "Syncing...",
  "topbar.syncTooltip": "Sync library metadata",
  "topbar.offlineTooltip": "Unavailable while offline",
  "topbar.upload": "Upload",
  "topbar.toDark": "Switch to dark mode",
  "topbar.toLight": "Switch to light mode",
  "topbar.switchLang": "Switch language (English / Tiếng Việt)",

  // App banners / toasts
  "app.syncingItems": "Syncing {count}...",
  "app.enrichingItems": "Enriching {count}...",
  "app.syncingAlbums": "Albums {count}...",
  "app.syncedWithSpace": "Synced {items} items — {space} use Drive storage",
  "app.synced": "Synced {items} items",
  "app.syncFailed": "Sync failed: {error}",
  "app.autoSyncingFor": "Syncing library metadata for {email}...",
  "app.queuedItems": "Queued {count} item(s) for upload",
  "app.queueFailed": "Queue failed: {error}",
  "app.offlineMode": "Offline mode",
  "app.offlineDesc": "browsing local cached library. Uploads & sync resume automatically when reconnected.",
  "app.quotaDetectedPrefix": "Detected",
  "app.quotaDetectedSuffix": "items ({size}) using Google Drive storage.",
  "app.openReclaimer": "Open Quota Reclaimer",
  "app.dismissAlert": "Dismiss alert",
  "app.dropOverlay": "Drop files, folders, or ZIP to upload",

  // PhotosPage
  "photos.mode.all": "All",
  "photos.mode.space_consuming": "Space-Consuming",
  "photos.mode.free": "Zero Quota",
  "photos.mode.videos": "Videos",
  "photos.mode.favorites": "Favorites",
  "photos.mode.archived": "Archived",
  "photos.mode.missing_exif": "Missing EXIF",
  "photos.allAlbums": "All Albums",
  "photos.minMb": "Min MB",
  "photos.searchPlaceholder": "Search filename...",
  "photos.noPreview": "No preview",
  "photos.selectTooltip": "Select (Shift+Click for range)",
  "photos.consumesTooltip": "Consumes {size}",
  "photos.selectedCount": "{count} items selected",
  "photos.favorite": "Favorite",
  "photos.unfavorite": "Unfavorite",
  "photos.archive": "Archive",
  "photos.unarchive": "Unarchive",
  "photos.album": "Album",
  "photos.remove": "Remove",
  "photos.reclaimStorage": "Reclaim Storage",
  "photos.moveToTrash": "Move to Trash",
  "photos.emptyTitle": "No photos cached for this filter",
  "photos.emptyDescBefore": "Connect a Google account and click",
  "photos.emptyDescAfter": "in the top bar.",
  "photos.deselectDay": "Deselect day",
  "photos.selectDay": "Select all in this day",
  "photos.loadedOf": "Loaded {loaded} of {total} cached items",
  "photos.loadingMore": "Loading more...",
  "photos.loadNext": "Load next {count}",
  "photos.addToAlbum": "Add to Album...",
  "photos.removeFromAlbum": "Remove from this Album",
  "photos.downloadOriginal": "Download Original",
  "photos.copyFilename": "Copy Filename",
  "photos.copiedFilename": "Copied filename",
  "photos.photoFallback": "Photo",
  "photos.favoritedToast": "Favorited {count} item(s)",
  "photos.unfavoritedToast": "Unfavorited {count} item(s)",
  "photos.favoriteFailed": "Favorite failed: {error}",
  "photos.archivedToast": "Archived {count} item(s)",
  "photos.unarchivedToast": "Unarchived {count} item(s)",
  "photos.archiveFailed": "Archive failed: {error}",
  "photos.trashedToast": "Moved {count} item(s) to Trash",
  "photos.trashedOneToast": "Moved item to Trash",
  "photos.reclaimQueuedToast": "Queued {count} item(s) for reclaim",
  "photos.reclaimQueuedOneToast": "Queued item for reclaim",
  "photos.removedFromAlbumToast": "Removed {count} item(s) from album",
  "photos.removeFromAlbumFailed": "Remove from album failed: {error}",
  "photos.downloadedToast": "Downloaded {size}",
  "photos.downloadFailed": "Download failed: {error}",
  "photos.addedToAlbumToast": "Added {count} item(s) to \"{album}\"",
  "photos.confirmTrashTitle": "Move {count} item(s) to Trash?",
  "photos.confirmTrashDesc": "Selected photos/videos will be moved to Google Photos Trash. You can still restore them from Trash within 60 days unless emptied.",
  "photos.confirmTrashBtn": "Yes, Move to Trash",
  "photos.confirmRemoveAlbumTitle": "Remove {count} item(s) from this album?",
  "photos.confirmRemoveAlbumDesc": "Items will only be removed from the album; they stay safely in your Google Photos library.",
  "photos.confirmRemoveAlbumBtn": "Yes, Remove",
  "photos.confirmReclaimTitle": "Reclaim {count} item(s)?",
  "photos.confirmReclaimDesc": "ZeroQuota will download originals locally, fix dates, move cloud originals to Trash, and re-upload them as zero-quota while restoring metadata.",
  "photos.confirmReclaimBtn": "Yes, Start Reclaim",

  // AlbumsPage
  "albums.title": "Albums",
  "albums.subtitle": "{count} cached albums · Right-click an album for options",
  "albums.searchPlaceholder": "Search albums...",
  "albums.newNamePlaceholder": "New album name",
  "albums.shared": "Shared",
  "albums.options": "Album options",
  "albums.itemOne": "{count} item",
  "albums.itemMany": "{count} items",
  "albums.emptyTitle": "No albums found",
  "albums.emptyDesc": "Sync your library or create a new album above.",
  "albums.openAlbum": "Open Album",
  "albums.copyName": "Copy Album Name",
  "albums.copiedName": "Copied album name",
  "albums.openWeb": "Open in Google Photos",
  "albums.deleteAlbum": "Delete Album",
  "albums.createdToast": "Created album \"{title}\"",
  "albums.createFailed": "Failed creating album: {error}",
  "albums.deletedToast": "Deleted album \"{title}\"",
  "albums.deleteFailed": "Delete album failed: {error}",
  "albums.confirmDeleteTitle": "Delete album \"{title}\"?",
  "albums.confirmDeleteDesc": "Only the album is deleted. All photos and videos inside it stay safely in your Google Photos library.",
  "albums.confirmDeleteBtn": "Yes, Delete Album",

  // Lightbox
  "lightbox.zoomIn": "Zoom In",
  "lightbox.zoomOut": "Zoom Out",
  "lightbox.resetZoom": "Reset Zoom (100%)",
  "lightbox.fit": "Fit",
  "lightbox.hideInfo": "Hide Info Panel",
  "lightbox.showInfo": "Show Info Panel",
  "lightbox.toggleInfo": "Toggle info (I)",
  "lightbox.prev": "Previous (←)",
  "lightbox.next": "Next (→)",
  "lightbox.close": "Close (Esc)",
  "lightbox.favoriteKey": "Favorite (F)",
  "lightbox.buffering": "Buffering video...",
  "lightbox.videoError": "Could not stream video in player.",
  "lightbox.playVideo": "Play video (streams on demand)",
  "lightbox.loadingFull": "Loading full resolution...",
  "lightbox.usesStorage": "Uses storage:",
  "lightbox.zeroQuota": "Zero quota (doesn't use storage)",
  "lightbox.description": "Description",
  "lightbox.descPlaceholder": "Add a description...",
  "lightbox.noDescription": "No description",
  "lightbox.captured": "Captured",
  "lightbox.editDate": "Click to edit date",
  "lightbox.uploaded": "Uploaded",
  "lightbox.quality": "Quality",
  "lightbox.originalQuality": "Original Quality",
  "lightbox.storageSaver": "Storage Saver",
  "lightbox.resolution": "Resolution",
  "lightbox.fileSize": "File size",
  "lightbox.duration": "Duration",
  "lightbox.source": "Source",
  "lightbox.camera": "Camera",
  "lightbox.location": "Location",
  "lightbox.albums": "Albums",
  "lightbox.descSaved": "Description saved",
  "lightbox.descFailed": "Failed saving description: {error}",
  "lightbox.dateUpdated": "Date updated",
  "lightbox.dateFailed": "Failed updating date: {error}",
  "lightbox.downloadedTo": "Downloaded {size} to {dest}",
  "lightbox.addedToAlbum": "Added to \"{album}\"",
  "lightbox.confirmTrashTitle": "Move this item to Trash?",
  "lightbox.confirmTrashDesc": "\"{filename}\" will be moved to Google Photos Trash.",
  "lightbox.confirmReclaimTitle": "Reclaim this item?",
  "lightbox.confirmReclaimDesc": "\"{filename}\" will be downloaded locally, verified, moved to Trash, and re-uploaded as zero-quota with its metadata restored.",
  "lightbox.confirmReclaimBtn": "Yes, Reclaim",

  // ReclaimerPage
  "reclaim.title": "Quota Reclaimer",
  "reclaim.subtitle": "Re-upload storage-counting items as zero-quota while keeping dates, albums, favorites, and descriptions.",
  "reclaim.itemsCount": "{count} items",
  "reclaim.start": "Start",
  "reclaim.jobs": "Jobs",
  "reclaim.noJobs": "No jobs yet.",
  "reclaim.freed": "{size} freed",
  "reclaim.selectJob": "Select a job to view progress.",
  "reclaim.summary": "{done} done · {failed} failed · {total} total ({pct}%)",
  "reclaim.pause": "Pause",
  "reclaim.stop": "Stop",
  "reclaim.resume": "Resume",
  "reclaim.emptyTrash": "Empty Trash",
  "reclaim.continue": "Continue",
  "reclaim.forceReupload": "Force Re-upload",
  "reclaim.step.downloading": "Download Local",
  "reclaim.step.exif": "Fix Date/EXIF",
  "reclaim.step.trashing": "Move to Trash",
  "reclaim.step.await_trash_purge": "Empty Trash",
  "reclaim.step.reuploading": "Re-upload & Restore",
  "reclaim.offlineBannerBefore": "Paused because the network went offline. Progress is saved — click",
  "reclaim.offlineBannerAfter": "once back online to continue from where it stopped.",
  "reclaim.trashBannerBefore": "Cloud originals are in Trash. Click",
  "reclaim.trashBannerAfter": "to finish deleting them — ZeroQuota auto-checks every 5s and resumes re-upload automatically.",
  "reclaim.colFile": "File",
  "reclaim.colSize": "Size",
  "reclaim.colSteps": "Steps",
  "reclaim.colStatus": "Status",
  "reclaim.confirmStartTitle": "Start Quota Reclaimer?",
  "reclaim.confirmStartDesc": "Download {count} items ({size}), fix dates/EXIF, and move cloud originals to Trash before re-uploading zero-quota?",
  "reclaim.confirmStartBtn": "Yes, Start",
  "reclaim.confirmStopTitle": "Stop Reclaim Job?",
  "reclaim.confirmStopDesc": "Current progress is saved locally in SQLite. You can resume later from the exact item where it stopped.",
  "reclaim.confirmStopBtn": "Yes, Stop",
  "reclaim.confirmForceTitle": "Force Re-upload Without Trash Check?",
  "reclaim.confirmForceDesc": "If Trash has not been emptied yet, duplicates may appear. Only continue if you are sure Trash is already cleared.",
  "reclaim.confirmForceBtn": "Yes, Force Re-upload",

  // SyncPage
  "sync.dropTitle": "Drag & Drop Upload",
  "sync.dropDesc": "Drop photos, videos, or folders anywhere to queue zero-quota backup for this account.",
  "sync.albumOptional": "Album (optional)",
  "sync.adding": "Adding...",
  "sync.chooseFiles": "Choose Files",
  "sync.queueTitle": "Transfer Queue",
  "sync.waitingNetwork": "Waiting for network",
  "sync.queueSummary": "{done}/{total} ({pct}%) · {completed} done · {skipped} skipped · {failed} failed",
  "sync.clearDone": "Clear Done",
  "sync.syncingFile": "Syncing {filename}",
  "sync.queueEmpty": "Queue is empty. Drop files or click Sync on a watched folder.",
  "sync.retryUpload": "Retry Upload",
  "sync.copyPath": "Copy File Path",
  "sync.clearFinished": "Clear Finished",
  "sync.watchedTitle": "Watched Folders",
  "sync.watchedDesc": "New media in these folders backs up automatically.",
  "sync.folderPlaceholder": "Folder path",
  "sync.addFolder": "Add Folder",
  "sync.noFolders": "No folders added yet.",
  "sync.scanNow": "Scan Now",
  "sync.pauseWatching": "Pause Watching",
  "sync.resumeWatching": "Resume Watching",
  "sync.copyFolderPath": "Copy Folder Path",
  "sync.removeFolder": "Remove Folder",
  "sync.notScanned": "Not scanned",
  "sync.syncBtn": "Sync",
  "sync.activityTitle": "Recent Activity",
  "sync.noActivity": "Nothing uploaded yet.",
  "sync.colFile": "File",
  "sync.colStatus": "Status",
  "sync.colTime": "Time",
  "sync.confirmStopTitle": "Stop Transfer Queue?",
  "sync.confirmStopDesc": "Remaining queued items will be cancelled. Already uploaded files remain safely in Google Photos.",
  "sync.confirmStopBtn": "Yes, Stop Queue",
  "sync.confirmRemoveTitle": "Remove Watched Folder?",
  "sync.confirmRemoveDesc": "Stop auto-syncing \"{path}\"? Local files will NOT be deleted.",
  "sync.confirmRemoveBtn": "Yes, Remove",

  // TakeoutPage
  "takeout.title": "Smart Takeout Import",
  "takeout.subtitle": "Import Google Takeout ZIPs or folders with automatic deduplication and date preservation.",
  "takeout.placeholder": "Select a takeout-*.zip or folder",
  "takeout.preview": "Preview",
  "takeout.importing": "Importing...",
  "takeout.import": "Import",
  "takeout.statTotal": "Total Media",
  "takeout.statDupes": "Duplicates Skipped",
  "takeout.statDates": "Dates Restored",
  "takeout.statUploaded": "Uploaded",
  "takeout.history": "History",
  "takeout.noImports": "No imports yet.",
  "takeout.colSource": "Source",
  "takeout.colStatus": "Status",
  "takeout.colMedia": "Media",
  "takeout.colDuplicates": "Duplicates",
  "takeout.colUploaded": "Uploaded",
  "takeout.colDate": "Date",

  // AccountsPage
  "accounts.title": "Google Accounts",
  "accounts.subtitle": "Each account has isolated library cache, watched folders, sync queue, and history.",
  "accounts.exportAll": "Export All",
  "accounts.addAccount": "Add Account",
  "accounts.connected": "Connected",
  "accounts.empty": "No accounts yet. Click Add Account to sign in or import JSON.",
  "accounts.setActive": "Set Active",
  "accounts.relinkWeb": "Link / Refresh Web Session",
  "accounts.exportJsonMenu": "Export Account JSON...",
  "accounts.copyEmail": "Copy Email",
  "accounts.copiedEmail": "Copied email.",
  "accounts.removeAccount": "Remove Account",
  "accounts.activeBadge": "Active",
  "accounts.uploadsLabel": "Uploads:",
  "accounts.libraryLabel": "Library:",
  "accounts.ready": "Ready",
  "accounts.notLinked": "Not linked",
  "accounts.export": "Export",
  "accounts.linkLibrary": "Link Library",
  "accounts.use": "Use",
  "accounts.addModalTitle": "Add Google Account",
  "accounts.tabOauth": "OAuth",
  "accounts.tabFile": "JSON File",
  "accounts.tabPaste": "Paste JSON",
  "accounts.signInGoogle": "Sign in with Google",
  "accounts.desktopOnly": "OAuth Mini-Window (Desktop App Only)",
  "accounts.orManual": "Or paste raw OAuth token / cookies",
  "accounts.oauthPlaceholder": "oauth_token or auth string (optional)",
  "accounts.cookiesPlaceholder": "photos.google.com cookie header (optional)",
  "accounts.connecting": "Connecting...",
  "accounts.connectManual": "Connect Manual",
  "accounts.fileHint": "Select a ZeroQuota exported .json file to import one or multiple accounts and their sync folders.",
  "accounts.importing": "Importing...",
  "accounts.chooseJson": "Choose JSON File",
  "accounts.importJson": "Import JSON",
  "accounts.exportTitle": "Export {target}",
  "accounts.allAccounts": "All Accounts",
  "accounts.exportWarning": "This JSON contains active login credentials and sync folder settings. Keep it private and never share it publicly.",
  "accounts.exportLoading": "Generating export JSON...",
  "accounts.copyClipboard": "Copy to Clipboard",
  "accounts.exportJsonFile": "Export JSON File",
  "accounts.previewJson": "Preview JSON",
  "accounts.msgLinkWeb": "Complete sign-in to link your Photos library.",
  "accounts.msgPopup": "Sign in in the popup window.",
  "accounts.msgSignedIn": "Signed in as {email}.",
  "accounts.msgConnected": "Account connected.",
  "accounts.msgSignInFailed": "Sign-in failed.",
  "accounts.msgImported": "Imported {count} account(s): {list}.",
  "accounts.msgNoImported": "No accounts imported.",
  "accounts.msgExported": "Exported {count} account(s) to {path}.",
  "accounts.msgDownloaded": "Downloaded {name}.",
  "accounts.confirmRemoveTitle": "Remove Google Account?",
  "accounts.confirmRemoveDesc": "Remove \"{email}\" from ZeroQuota? Saved tokens and sessions on this device will be deleted. Your cloud photos are NOT affected.",
  "accounts.confirmRemoveBtn": "Yes, Remove Account",

  // SettingsPage
  "settings.appearanceTitle": "Appearance & Language",
  "settings.appearanceDesc": "Customize the interface theme and display language.",
  "settings.themeLabel": "Theme",
  "settings.themeLight": "Light",
  "settings.themeDark": "Dark",
  "settings.languageLabel": "Language",
  "settings.langEn": "English",
  "settings.langVi": "Tiếng Việt",
  "settings.uploadOptions": "Upload Options",
  "settings.uploadThreads": "Upload Threads",
  "settings.useQuota": "Use Quota",
  "settings.useQuotaHint": "Off = zero-quota backup mode",
  "settings.storageSaver": "Storage Saver Quality",
  "settings.recursiveUpload": "Recursive Directory Upload",
  "settings.forceUpload": "Force Upload",
  "settings.forceUploadHint": "Upload even if file already exists in library",
  "settings.pairLivePhotos": "Pair Apple Live Photos",
  "settings.skipIncompleteLive": "Skip Incomplete Live Photos",
  "settings.updateExistingLive": "Update Existing Photos to Live Photos",
  "settings.disableFilter": "Disable Unsupported Files Filter",
  "settings.dateFromFilename": "Set Upload Date from Filename",
  "settings.deleteFromHost": "Delete From Host After Upload",
  "settings.deleteFromHostHint": "Permanently deletes local files after successful upload",
  "settings.autoSyncFolders": "Auto-Sync Watched Folders",
  "settings.autoStart": "Launch at Startup (Minimized to Tray)",
  "settings.autoStartHint": "Supports Windows, macOS, and Linux (off by default)",
  "settings.proxyUrl": "Proxy URL (optional)",
  "settings.timezone": "Timezone (UTC offset)",
  "settings.webAccess": "Web Access",
  "settings.webAccessDesc": "Open ZeroQuota from a browser on your network.",
  "settings.host": "Host",
  "settings.port": "Port",
  "settings.accessToken": "Access Token",
  "settings.tokenPlaceholder": "Required for LAN (0.0.0.0)",
  "settings.generate": "Generate",
  "settings.statusTitle": "Status",
  "settings.uploadEngine": "Upload Engine:",
  "settings.metadataTool": "Metadata Tool:",
  "settings.ready": "Ready",
  "settings.missing": "Missing",
  "settings.notInstalled": "Not installed",
  "settings.reportBug": "Report Bug on GitHub",
  "settings.openLogs": "Open Logs Folder",
  "settings.confirmDeleteHostTitle": "Enable Delete From Host After Upload?",
  "settings.confirmDeleteHostDesc": "When enabled, local photos and videos will be permanently deleted from your computer immediately after uploading. Are you sure?",
  "settings.confirmDeleteHostBtn": "Yes, Enable",

  // QuotaModal
  "quota.title": "Storage & Google One Details",
  "quota.usedOf": "used of {total}",
  "quota.free": "{size} free",
  "quota.fallbackNote": "Showing Google Photos summary (Google One page unavailable for this session).",
  "quota.openService": "Open {name}",
  "quota.expires": "Expires: {date}",
  "quota.familyGroup": "Family Group ({count})",
  "quota.reclaimBannerBefore": "Photos items ({size}) are counting toward quota.",
  "quota.openReclaimer": "Open Reclaimer",

  // AddToAlbumModal
  "addAlbum.title": "Add {count} item(s) to Album",
  "addAlbum.placeholder": "New album name...",
  "addAlbum.empty": "No albums yet. Create one above.",
  "addAlbum.itemsCount": "{count} items",

  // Errors
  "error.boundaryTitle": "ZeroQuota hit an unexpected error",
  "error.unknownRender": "Unknown rendering error",
  "error.capturedAt": "Captured at {time}",
  "error.techDetails": "Technical details & stack trace",
  "error.logFile": "Log file:",
  "error.reportIssue": "Report Issue on GitHub",
  "error.copyReport": "Copy Report",
  "error.openLogFile": "Open Log File",
  "error.reloadApp": "Reload App",
  "error.capturedSource": "Error captured ({source})",
  "error.dismiss": "Dismiss error",
  "error.reportShort": "Report on GitHub",
  "error.logShort": "Log File",

  // Statuses
  "status.idle": "Idle",
  "status.running": "Running",
  "status.paused": "Paused",
  "status.paused_offline": "Paused (Offline)",
  "status.stopped": "Stopped",
  "status.waiting_network": "Waiting for network",
  "status.queued": "Queued",
  "status.pending": "Pending",
  "status.downloading": "Downloading",
  "status.verified": "Verified",
  "status.exif": "Fixing EXIF",
  "status.exif_fixed": "EXIF Fixed",
  "status.trashing": "Moving to Trash",
  "status.await_trash_purge": "Awaiting Empty Trash",
  "status.reuploading": "Re-uploading",
  "status.restoring": "Restoring",
  "status.restoring_albums": "Restoring Albums",
  "status.uploading": "Uploading",
  "status.uploaded": "Uploaded",
  "status.done": "Done",
  "status.completed_with_errors": "Done (with errors)",
  "status.skipped": "Skipped",
  "status.failed": "Failed",
  "status.cancelled": "Cancelled",
  "status.dry_run": "Preview",

  // Reclaimer pills & live progress
  "reclaim.pillDl": "DL",
  "reclaim.pillExif": "EXIF",
  "reclaim.pillTrash": "Trash",
  "reclaim.pillUp": "Up",
  "reclaim.prog.downloading": "Downloading {name}",
  "reclaim.prog.exif": "Embedding date for {name}",
  "reclaim.prog.trashing": "Moving verified items to Trash",
  "reclaim.prog.reuploading": "Re-uploading {name}",
  "reclaim.prog.restoring": "Restoring albums & metadata for {name}",
  "reclaim.prog.done": "Completed {name}",
  "reclaim.prog.paused": "Paused",
  "reclaim.prog.paused_offline": "Network offline — paused safely",
  "reclaim.prog.stopped": "Stopped by user",

  // Auth progress & dialog filters
  "accounts.authConnecting": "Completing sign-in...",
  "accounts.authConnectedLinking": "Connected {email} — linking Photos library...",
  "accounts.authNoEmail": "Google sign-in completed but no email was returned.",
  "accounts.failedPrefix": "Failed: {list}",
  "accounts.filterJsonAccount": "JSON Account File",
  "accounts.filterJson": "JSON File",
  "takeout.filterZip": "Takeout ZIP",
} as const;

export type TranslationKey = keyof typeof EN;

const VI: Record<TranslationKey, string> = {
  // Common
  "common.cancel": "Hủy",
  "common.confirm": "Xác nhận",
  "common.no": "Không",
  "common.save": "Lưu",
  "common.saved": "Đã lưu.",
  "common.clear": "Xóa",
  "common.close": "Đóng",
  "common.refresh": "Làm mới",
  "common.copy": "Sao chép",
  "common.copied": "Đã sao chép!",
  "common.retry": "Thử lại",
  "common.create": "Tạo",
  "common.browse": "Chọn tệp",
  "common.on": "Bật",
  "common.off": "Tắt",
  "common.idle": "Nghỉ",
  "common.online": "Trực tuyến",
  "common.open": "Mở",
  "common.select": "Chọn",
  "common.deselect": "Bỏ chọn",
  "common.edit": "Sửa",
  "common.unknown": "Không rõ",

  // Sidebar
  "nav.photos": "Ảnh",
  "nav.albums": "Album",
  "nav.reclaimer": "Thu hồi dung lượng",
  "nav.sync": "Tự động đồng bộ & Tải lên",
  "nav.takeout": "Nhập Takeout",
  "nav.accounts": "Tài khoản",
  "nav.settings": "Cài đặt",
  "sidebar.subtitle": "Ứng dụng Google Photos",
  "sidebar.autoSync": "Tự động đồng bộ",
  "sidebar.watching": "Đang theo dõi",
  "sidebar.webUi": "WebUI",

  // TopBar
  "topbar.openMenu": "Mở menu",
  "topbar.noAccount": "Chưa kết nối tài khoản",
  "topbar.quotaTooltip": "Nhấn để xem chi tiết bộ nhớ & gói Google One",
  "topbar.syncLibrary": "Đồng bộ thư viện",
  "topbar.syncing": "Đang đồng bộ...",
  "topbar.syncTooltip": "Đồng bộ metadata thư viện",
  "topbar.offlineTooltip": "Không khả dụng khi ngoại tuyến",
  "topbar.upload": "Tải lên",
  "topbar.toDark": "Chuyển sang chế độ tối",
  "topbar.toLight": "Chuyển sang chế độ sáng",
  "topbar.switchLang": "Đổi ngôn ngữ (English / Tiếng Việt)",

  // App banners / toasts
  "app.syncingItems": "Đang đồng bộ {count}...",
  "app.enrichingItems": "Đang lấy thông tin {count}...",
  "app.syncingAlbums": "Album {count}...",
  "app.syncedWithSpace": "Đã đồng bộ {items} mục — {space} đang tốn dung lượng Drive",
  "app.synced": "Đã đồng bộ {items} mục",
  "app.syncFailed": "Đồng bộ lỗi: {error}",
  "app.autoSyncingFor": "Đang đồng bộ metadata cho {email}...",
  "app.queuedItems": "Đã thêm {count} mục vào hàng đợi tải lên",
  "app.queueFailed": "Thêm hàng đợi lỗi: {error}",
  "app.offlineMode": "Chế độ ngoại tuyến",
  "app.offlineDesc": "đang xem thư viện đã lưu trên máy. Tải lên & đồng bộ sẽ tự tiếp tục khi có mạng.",
  "app.quotaDetectedPrefix": "Phát hiện",
  "app.quotaDetectedSuffix": "mục ({size}) đang tốn dung lượng Google Drive.",
  "app.openReclaimer": "Mở Thu hồi dung lượng",
  "app.dismissAlert": "Ẩn thông báo",
  "app.dropOverlay": "Thả tệp, thư mục hoặc ZIP để tải lên",

  // PhotosPage
  "photos.mode.all": "Tất cả",
  "photos.mode.space_consuming": "Tốn dung lượng",
  "photos.mode.free": "Không tốn quota",
  "photos.mode.videos": "Video",
  "photos.mode.favorites": "Yêu thích",
  "photos.mode.archived": "Lưu trữ",
  "photos.mode.missing_exif": "Thiếu EXIF",
  "photos.allAlbums": "Tất cả album",
  "photos.minMb": "MB tối thiểu",
  "photos.searchPlaceholder": "Tìm tên tệp...",
  "photos.noPreview": "Không có xem trước",
  "photos.selectTooltip": "Chọn (Shift+Click để chọn vùng)",
  "photos.consumesTooltip": "Tốn {size}",
  "photos.selectedCount": "Đã chọn {count} mục",
  "photos.favorite": "Yêu thích",
  "photos.unfavorite": "Bỏ yêu thích",
  "photos.archive": "Lưu trữ",
  "photos.unarchive": "Bỏ lưu trữ",
  "photos.album": "Album",
  "photos.remove": "Gỡ",
  "photos.reclaimStorage": "Thu hồi dung lượng",
  "photos.moveToTrash": "Chuyển vào thùng rác",
  "photos.emptyTitle": "Không có ảnh phù hợp bộ lọc này",
  "photos.emptyDescBefore": "Kết nối tài khoản Google và nhấn",
  "photos.emptyDescAfter": "ở thanh trên cùng.",
  "photos.deselectDay": "Bỏ chọn ngày này",
  "photos.selectDay": "Chọn tất cả trong ngày",
  "photos.loadedOf": "Đã tải {loaded} / {total} mục đã lưu",
  "photos.loadingMore": "Đang tải thêm...",
  "photos.loadNext": "Tải tiếp {count} mục",
  "photos.addToAlbum": "Thêm vào album...",
  "photos.removeFromAlbum": "Gỡ khỏi album này",
  "photos.downloadOriginal": "Tải bản gốc",
  "photos.copyFilename": "Sao chép tên tệp",
  "photos.copiedFilename": "Đã sao chép tên tệp",
  "photos.photoFallback": "Ảnh",
  "photos.favoritedToast": "Đã thích {count} mục",
  "photos.unfavoritedToast": "Đã bỏ thích {count} mục",
  "photos.favoriteFailed": "Thao tác yêu thích lỗi: {error}",
  "photos.archivedToast": "Đã lưu trữ {count} mục",
  "photos.unarchivedToast": "Đã bỏ lưu trữ {count} mục",
  "photos.archiveFailed": "Thao tác lưu trữ lỗi: {error}",
  "photos.trashedToast": "Đã chuyển {count} mục vào thùng rác",
  "photos.trashedOneToast": "Đã chuyển mục vào thùng rác",
  "photos.reclaimQueuedToast": "Đã đưa {count} mục vào hàng đợi thu hồi",
  "photos.reclaimQueuedOneToast": "Đã đưa mục vào hàng đợi thu hồi",
  "photos.removedFromAlbumToast": "Đã gỡ {count} mục khỏi album",
  "photos.removeFromAlbumFailed": "Gỡ khỏi album lỗi: {error}",
  "photos.downloadedToast": "Đã tải {size}",
  "photos.downloadFailed": "Tải xuống lỗi: {error}",
  "photos.addedToAlbumToast": "Đã thêm {count} mục vào \"{album}\"",
  "photos.confirmTrashTitle": "Chuyển {count} mục vào thùng rác?",
  "photos.confirmTrashDesc": "Các ảnh/video đã chọn sẽ chuyển vào thùng rác Google Photos. Bạn vẫn có thể khôi phục trong 60 ngày nếu chưa dọn thùng rác.",
  "photos.confirmTrashBtn": "Có, chuyển vào thùng rác",
  "photos.confirmRemoveAlbumTitle": "Gỡ {count} mục khỏi album này?",
  "photos.confirmRemoveAlbumDesc": "Các mục chỉ bị gỡ khỏi album và vẫn nằm an toàn trong thư viện Google Photos của bạn.",
  "photos.confirmRemoveAlbumBtn": "Có, gỡ",
  "photos.confirmReclaimTitle": "Thu hồi dung lượng {count} mục?",
  "photos.confirmReclaimDesc": "ZeroQuota sẽ tải bản gốc về máy, sửa ngày giờ, chuyển bản gốc trên cloud vào thùng rác và tải lên lại ở chế độ không tốn quota kèm khôi phục thông tin.",
  "photos.confirmReclaimBtn": "Có, bắt đầu thu hồi",

  // AlbumsPage
  "albums.title": "Album",
  "albums.subtitle": "{count} album đã lưu · Nhấn chuột phải vào album để xem tùy chọn",
  "albums.searchPlaceholder": "Tìm album...",
  "albums.newNamePlaceholder": "Tên album mới",
  "albums.shared": "Đã chia sẻ",
  "albums.options": "Tùy chọn album",
  "albums.itemOne": "{count} mục",
  "albums.itemMany": "{count} mục",
  "albums.emptyTitle": "Chưa có album nào",
  "albums.emptyDesc": "Đồng bộ thư viện hoặc tạo album mới ở trên.",
  "albums.openAlbum": "Mở album",
  "albums.copyName": "Sao chép tên album",
  "albums.copiedName": "Đã sao chép tên album",
  "albums.openWeb": "Mở trên Google Photos",
  "albums.deleteAlbum": "Xóa album",
  "albums.createdToast": "Đã tạo album \"{title}\"",
  "albums.createFailed": "Tạo album lỗi: {error}",
  "albums.deletedToast": "Đã xóa album \"{title}\"",
  "albums.deleteFailed": "Xóa album lỗi: {error}",
  "albums.confirmDeleteTitle": "Xóa album \"{title}\"?",
  "albums.confirmDeleteDesc": "Chỉ xóa album. Toàn bộ ảnh và video bên trong vẫn nằm an toàn trong thư viện Google Photos.",
  "albums.confirmDeleteBtn": "Có, xóa album",

  // Lightbox
  "lightbox.zoomIn": "Phóng to",
  "lightbox.zoomOut": "Thu nhỏ",
  "lightbox.resetZoom": "Đặt lại thu phóng (100%)",
  "lightbox.fit": "Vừa màn hình",
  "lightbox.hideInfo": "Ẩn bảng thông tin",
  "lightbox.showInfo": "Hiện bảng thông tin",
  "lightbox.toggleInfo": "Ẩn/hiện thông tin (I)",
  "lightbox.prev": "Trước (←)",
  "lightbox.next": "Tiếp (→)",
  "lightbox.close": "Đóng (Esc)",
  "lightbox.favoriteKey": "Yêu thích (F)",
  "lightbox.buffering": "Đang tải video...",
  "lightbox.videoError": "Không thể phát luồng video trong trình phát.",
  "lightbox.playVideo": "Phát video (phát trực tuyến theo yêu cầu)",
  "lightbox.loadingFull": "Đang tải độ phân giải gốc...",
  "lightbox.usesStorage": "Tốn dung lượng:",
  "lightbox.zeroQuota": "Không tốn quota",
  "lightbox.description": "Mô tả",
  "lightbox.descPlaceholder": "Thêm mô tả...",
  "lightbox.noDescription": "Chưa có mô tả",
  "lightbox.captured": "Ngày chụp",
  "lightbox.editDate": "Nhấn để sửa ngày",
  "lightbox.uploaded": "Ngày tải lên",
  "lightbox.quality": "Chất lượng",
  "lightbox.originalQuality": "Chất lượng gốc",
  "lightbox.storageSaver": "Tiết kiệm dung lượng",
  "lightbox.resolution": "Độ phân giải",
  "lightbox.fileSize": "Dung lượng tệp",
  "lightbox.duration": "Thời lượng",
  "lightbox.source": "Nguồn",
  "lightbox.camera": "Thiết bị chụp",
  "lightbox.location": "Vị trí",
  "lightbox.albums": "Album",
  "lightbox.descSaved": "Đã lưu mô tả",
  "lightbox.descFailed": "Lưu mô tả lỗi: {error}",
  "lightbox.dateUpdated": "Đã cập nhật ngày",
  "lightbox.dateFailed": "Cập nhật ngày lỗi: {error}",
  "lightbox.downloadedTo": "Đã tải {size} tới {dest}",
  "lightbox.addedToAlbum": "Đã thêm vào \"{album}\"",
  "lightbox.confirmTrashTitle": "Chuyển mục này vào thùng rác?",
  "lightbox.confirmTrashDesc": "\"{filename}\" sẽ được chuyển vào thùng rác Google Photos.",
  "lightbox.confirmReclaimTitle": "Thu hồi mục này?",
  "lightbox.confirmReclaimDesc": "\"{filename}\" sẽ được tải về máy, kiểm tra, chuyển vào thùng rác và tải lên lại không tốn quota kèm khôi phục thông tin.",
  "lightbox.confirmReclaimBtn": "Có, thu hồi",

  // ReclaimerPage
  "reclaim.title": "Thu hồi dung lượng",
  "reclaim.subtitle": "Tải lên lại các mục đang tốn dung lượng ở chế độ không tốn quota, giữ nguyên ngày chụp, album, yêu thích và mô tả.",
  "reclaim.itemsCount": "{count} mục",
  "reclaim.start": "Bắt đầu",
  "reclaim.jobs": "Tác vụ",
  "reclaim.noJobs": "Chưa có tác vụ nào.",
  "reclaim.freed": "Đã giải phóng {size}",
  "reclaim.selectJob": "Chọn một tác vụ để xem tiến trình.",
  "reclaim.summary": "{done} xong · {failed} lỗi · {total} tổng ({pct}%)",
  "reclaim.pause": "Tạm dừng",
  "reclaim.stop": "Dừng",
  "reclaim.resume": "Tiếp tục",
  "reclaim.emptyTrash": "Mở thùng rác",
  "reclaim.continue": "Tiếp tục",
  "reclaim.forceReupload": "Ép tải lên lại",
  "reclaim.step.downloading": "Tải về máy",
  "reclaim.step.exif": "Sửa ngày/EXIF",
  "reclaim.step.trashing": "Chuyển thùng rác",
  "reclaim.step.await_trash_purge": "Dọn thùng rác",
  "reclaim.step.reuploading": "Tải lên & khôi phục",
  "reclaim.offlineBannerBefore": "Đã tạm dừng vì mất mạng. Tiến trình đã được lưu — nhấn",
  "reclaim.offlineBannerAfter": "khi có mạng lại để chạy tiếp.",
  "reclaim.trashBannerBefore": "Bản gốc trên cloud đã vào thùng rác. Nhấn",
  "reclaim.trashBannerAfter": "để xóa hẳn — ZeroQuota tự kiểm tra mỗi 5 giây và tự chạy tiếp tải lên lại.",
  "reclaim.colFile": "Tệp",
  "reclaim.colSize": "Dung lượng",
  "reclaim.colSteps": "Bước",
  "reclaim.colStatus": "Trạng thái",
  "reclaim.confirmStartTitle": "Bắt đầu thu hồi dung lượng?",
  "reclaim.confirmStartDesc": "Tải {count} mục ({size}), sửa ngày/EXIF và chuyển bản gốc trên cloud vào thùng rác trước khi tải lên lại không tốn quota?",
  "reclaim.confirmStartBtn": "Có, bắt đầu",
  "reclaim.confirmStopTitle": "Dừng tác vụ thu hồi?",
  "reclaim.confirmStopDesc": "Tiến trình hiện tại được lưu cục bộ trong SQLite. Bạn có thể tiếp tục sau đúng từ mục đang dừng.",
  "reclaim.confirmStopBtn": "Có, dừng",
  "reclaim.confirmForceTitle": "Ép tải lên lại không kiểm tra thùng rác?",
  "reclaim.confirmForceDesc": "Nếu thùng rác chưa được dọn sạch, ảnh trùng có thể xuất hiện. Chỉ tiếp tục khi chắc chắn đã dọn thùng rác.",
  "reclaim.confirmForceBtn": "Có, ép tải lên lại",

  // SyncPage
  "sync.dropTitle": "Kéo & thả để tải lên",
  "sync.dropDesc": "Thả ảnh, video hoặc thư mục bất kỳ đâu để xếp hàng sao lưu không tốn quota cho tài khoản này.",
  "sync.albumOptional": "Album (tùy chọn)",
  "sync.adding": "Đang thêm...",
  "sync.chooseFiles": "Chọn tệp",
  "sync.queueTitle": "Hàng đợi truyền tải",
  "sync.waitingNetwork": "Đang chờ mạng",
  "sync.queueSummary": "{done}/{total} ({pct}%) · {completed} xong · {skipped} bỏ qua · {failed} lỗi",
  "sync.clearDone": "Xóa đã xong",
  "sync.syncingFile": "Đang đồng bộ {filename}",
  "sync.queueEmpty": "Hàng đợi trống. Thả tệp hoặc nhấn Đồng bộ trên thư mục theo dõi.",
  "sync.retryUpload": "Thử tải lại",
  "sync.copyPath": "Sao chép đường dẫn tệp",
  "sync.clearFinished": "Xóa mục đã hoàn tất",
  "sync.watchedTitle": "Thư mục theo dõi",
  "sync.watchedDesc": "Ảnh/video mới trong các thư mục này sẽ được tự động sao lưu.",
  "sync.folderPlaceholder": "Đường dẫn thư mục",
  "sync.addFolder": "Thêm thư mục",
  "sync.noFolders": "Chưa thêm thư mục nào.",
  "sync.scanNow": "Quét ngay",
  "sync.pauseWatching": "Tạm dừng theo dõi",
  "sync.resumeWatching": "Tiếp tục theo dõi",
  "sync.copyFolderPath": "Sao chép đường dẫn thư mục",
  "sync.removeFolder": "Xóa thư mục",
  "sync.notScanned": "Chưa quét",
  "sync.syncBtn": "Đồng bộ",
  "sync.activityTitle": "Hoạt động gần đây",
  "sync.noActivity": "Chưa có lượt tải lên nào.",
  "sync.colFile": "Tệp",
  "sync.colStatus": "Trạng thái",
  "sync.colTime": "Thời gian",
  "sync.confirmStopTitle": "Dừng hàng đợi truyền tải?",
  "sync.confirmStopDesc": "Các mục còn lại trong hàng đợi sẽ bị hủy. Tệp đã tải lên vẫn an toàn trên Google Photos.",
  "sync.confirmStopBtn": "Có, dừng hàng đợi",
  "sync.confirmRemoveTitle": "Xóa thư mục theo dõi?",
  "sync.confirmRemoveDesc": "Ngừng tự động đồng bộ \"{path}\"? Tệp trên máy sẽ KHÔNG bị xóa.",
  "sync.confirmRemoveBtn": "Có, xóa",

  // TakeoutPage
  "takeout.title": "Nhập Takeout thông minh",
  "takeout.subtitle": "Nhập file ZIP hoặc thư mục Google Takeout, tự động lọc trùng và giữ đúng ngày giờ.",
  "takeout.placeholder": "Chọn tệp takeout-*.zip hoặc thư mục",
  "takeout.preview": "Xem trước",
  "takeout.importing": "Đang nhập...",
  "takeout.import": "Nhập",
  "takeout.statTotal": "Tổng tệp media",
  "takeout.statDupes": "Đã bỏ qua trùng",
  "takeout.statDates": "Đã khôi phục ngày",
  "takeout.statUploaded": "Đã tải lên",
  "takeout.history": "Lịch sử",
  "takeout.noImports": "Chưa có lượt nhập nào.",
  "takeout.colSource": "Nguồn",
  "takeout.colStatus": "Trạng thái",
  "takeout.colMedia": "Media",
  "takeout.colDuplicates": "Trùng lặp",
  "takeout.colUploaded": "Đã tải lên",
  "takeout.colDate": "Ngày",

  // AccountsPage
  "accounts.title": "Tài khoản Google",
  "accounts.subtitle": "Mỗi tài khoản có bộ nhớ đệm thư viện, thư mục theo dõi, hàng đợi và lịch sử riêng biệt.",
  "accounts.exportAll": "Xuất tất cả",
  "accounts.addAccount": "Thêm tài khoản",
  "accounts.connected": "Đã kết nối",
  "accounts.empty": "Chưa có tài khoản nào. Nhấn Thêm tài khoản để đăng nhập hoặc nhập JSON.",
  "accounts.setActive": "Đặt làm mặc định",
  "accounts.relinkWeb": "Liên kết / làm mới phiên Web",
  "accounts.exportJsonMenu": "Xuất JSON tài khoản...",
  "accounts.copyEmail": "Sao chép email",
  "accounts.copiedEmail": "Đã sao chép email.",
  "accounts.removeAccount": "Xóa tài khoản",
  "accounts.activeBadge": "Đang dùng",
  "accounts.uploadsLabel": "Tải lên:",
  "accounts.libraryLabel": "Thư viện:",
  "accounts.ready": "Sẵn sàng",
  "accounts.notLinked": "Chưa liên kết",
  "accounts.export": "Xuất",
  "accounts.linkLibrary": "Liên kết thư viện",
  "accounts.use": "Dùng",
  "accounts.addModalTitle": "Thêm tài khoản Google",
  "accounts.tabOauth": "OAuth",
  "accounts.tabFile": "Tệp JSON",
  "accounts.tabPaste": "Dán JSON",
  "accounts.signInGoogle": "Đăng nhập bằng Google",
  "accounts.desktopOnly": "Cửa sổ OAuth (chỉ hỗ trợ app desktop)",
  "accounts.orManual": "Hoặc dán OAuth token / cookie thủ công",
  "accounts.oauthPlaceholder": "oauth_token hoặc chuỗi auth (tùy chọn)",
  "accounts.cookiesPlaceholder": "Cookie header của photos.google.com (tùy chọn)",
  "accounts.connecting": "Đang kết nối...",
  "accounts.connectManual": "Kết nối thủ công",
  "accounts.fileHint": "Chọn tệp .json do ZeroQuota xuất để nhập một hoặc nhiều tài khoản cùng thư mục đồng bộ.",
  "accounts.importing": "Đang nhập...",
  "accounts.chooseJson": "Chọn tệp JSON",
  "accounts.importJson": "Nhập JSON",
  "accounts.exportTitle": "Xuất {target}",
  "accounts.allAccounts": "Tất cả tài khoản",
  "accounts.exportWarning": "Tệp JSON này chứa thông tin đăng nhập và cài đặt đồng bộ. Hãy giữ bí mật và không chia sẻ công khai.",
  "accounts.exportLoading": "Đang tạo dữ liệu JSON...",
  "accounts.copyClipboard": "Sao chép clipboard",
  "accounts.exportJsonFile": "Lưu tệp JSON",
  "accounts.previewJson": "Xem trước JSON",
  "accounts.msgLinkWeb": "Hoàn tất đăng nhập để liên kết thư viện Photos.",
  "accounts.msgPopup": "Đăng nhập trong cửa sổ bật lên.",
  "accounts.msgSignedIn": "Đã đăng nhập với {email}.",
  "accounts.msgConnected": "Đã kết nối tài khoản.",
  "accounts.msgSignInFailed": "Đăng nhập thất bại.",
  "accounts.msgImported": "Đã nhập {count} tài khoản: {list}.",
  "accounts.msgNoImported": "Không nhập được tài khoản nào.",
  "accounts.msgExported": "Đã xuất {count} tài khoản tới {path}.",
  "accounts.msgDownloaded": "Đã tải xuống {name}.",
  "accounts.confirmRemoveTitle": "Xóa tài khoản Google?",
  "accounts.confirmRemoveDesc": "Xóa \"{email}\" khỏi ZeroQuota? Token và phiên đã lưu trên thiết bị này sẽ bị xóa. Ảnh trên cloud KHÔNG bị ảnh hưởng.",
  "accounts.confirmRemoveBtn": "Có, xóa tài khoản",

  // SettingsPage
  "settings.appearanceTitle": "Giao diện & Ngôn ngữ",
  "settings.appearanceDesc": "Tùy chỉnh chế độ sáng/tối và ngôn ngữ hiển thị.",
  "settings.themeLabel": "Giao diện",
  "settings.themeLight": "Sáng",
  "settings.themeDark": "Tối",
  "settings.languageLabel": "Ngôn ngữ",
  "settings.langEn": "English",
  "settings.langVi": "Tiếng Việt",
  "settings.uploadOptions": "Tùy chọn tải lên",
  "settings.uploadThreads": "Số luồng tải lên",
  "settings.useQuota": "Sử dụng dung lượng Drive",
  "settings.useQuotaHint": "Tắt = chế độ sao lưu không tốn quota",
  "settings.storageSaver": "Chất lượng tiết kiệm dung lượng",
  "settings.recursiveUpload": "Tải lên cả thư mục con",
  "settings.forceUpload": "Ép tải lên lại",
  "settings.forceUploadHint": "Tải lên ngay cả khi tệp đã có trong thư viện",
  "settings.pairLivePhotos": "Ghép Apple Live Photos",
  "settings.skipIncompleteLive": "Bỏ qua Live Photos thiếu tệp",
  "settings.updateExistingLive": "Cập nhật ảnh cũ thành Live Photos",
  "settings.disableFilter": "Tắt bộ lọc định dạng không hỗ trợ",
  "settings.dateFromFilename": "Lấy ngày tải lên từ tên tệp",
  "settings.deleteFromHost": "Xóa tệp gốc trên máy sau khi tải lên",
  "settings.deleteFromHostHint": "Xóa vĩnh viễn tệp trên máy ngay sau khi tải lên thành công",
  "settings.autoSyncFolders": "Tự động đồng bộ thư mục theo dõi",
  "settings.autoStart": "Khởi động cùng hệ thống (thu nhỏ vào khay)",
  "settings.autoStartHint": "Hỗ trợ Windows, macOS và Linux (mặc định tắt)",
  "settings.proxyUrl": "Proxy URL (tùy chọn)",
  "settings.timezone": "Múi giờ (lệch UTC)",
  "settings.webAccess": "Truy cập Web",
  "settings.webAccessDesc": "Mở ZeroQuota từ trình duyệt trong mạng của bạn.",
  "settings.host": "Host",
  "settings.port": "Cổng",
  "settings.accessToken": "Mã truy cập (Token)",
  "settings.tokenPlaceholder": "Bắt buộc khi mở LAN (0.0.0.0)",
  "settings.generate": "Tạo mã",
  "settings.statusTitle": "Trạng thái",
  "settings.uploadEngine": "Bộ tải lên:",
  "settings.metadataTool": "Công cụ metadata:",
  "settings.ready": "Sẵn sàng",
  "settings.missing": "Thiếu",
  "settings.notInstalled": "Chưa cài đặt",
  "settings.reportBug": "Báo lỗi trên GitHub",
  "settings.openLogs": "Mở thư mục log",
  "settings.confirmDeleteHostTitle": "Bật tự động xóa tệp trên máy sau khi tải lên?",
  "settings.confirmDeleteHostDesc": "Khi bật, ảnh và video trên máy sẽ bị xóa vĩnh viễn ngay sau khi tải lên xong. Bạn có chắc chắn?",
  "settings.confirmDeleteHostBtn": "Có, bật",

  // QuotaModal
  "quota.title": "Chi tiết bộ nhớ & Google One",
  "quota.usedOf": "đã dùng trên {total}",
  "quota.free": "Còn trống {size}",
  "quota.fallbackNote": "Đang hiển thị tóm tắt từ Google Photos (không tải được trang Google One cho phiên này).",
  "quota.openService": "Mở {name}",
  "quota.expires": "Hết hạn: {date}",
  "quota.familyGroup": "Nhóm gia đình ({count})",
  "quota.reclaimBannerBefore": "mục Photos ({size}) đang tốn dung lượng.",
  "quota.openReclaimer": "Mở Thu hồi",

  // AddToAlbumModal
  "addAlbum.title": "Thêm {count} mục vào Album",
  "addAlbum.placeholder": "Tên album mới...",
  "addAlbum.empty": "Chưa có album nào. Tạo mới ở trên.",
  "addAlbum.itemsCount": "{count} mục",

  // Errors
  "error.boundaryTitle": "ZeroQuota gặp lỗi ngoài ý muốn",
  "error.unknownRender": "Lỗi hiển thị không xác định",
  "error.capturedAt": "Ghi nhận lúc {time}",
  "error.techDetails": "Chi tiết kỹ thuật & stack trace",
  "error.logFile": "Tệp log:",
  "error.reportIssue": "Báo lỗi lên GitHub",
  "error.copyReport": "Sao chép báo cáo",
  "error.openLogFile": "Mở tệp log",
  "error.reloadApp": "Tải lại ứng dụng",
  "error.capturedSource": "Đã bắt lỗi ({source})",
  "error.dismiss": "Đóng thông báo lỗi",
  "error.reportShort": "Báo trên GitHub",
  "error.logShort": "Tệp log",

  // Statuses
  "status.idle": "Nghỉ",
  "status.running": "Đang chạy",
  "status.paused": "Tạm dừng",
  "status.paused_offline": "Tạm dừng (Ngoại tuyến)",
  "status.stopped": "Đã dừng",
  "status.waiting_network": "Đang chờ mạng",
  "status.queued": "Chờ xử lý",
  "status.pending": "Đang chờ",
  "status.downloading": "Đang tải về",
  "status.verified": "Đã kiểm tra",
  "status.exif": "Đang sửa EXIF",
  "status.exif_fixed": "Đã sửa EXIF",
  "status.trashing": "Đang chuyển thùng rác",
  "status.await_trash_purge": "Chờ dọn thùng rác",
  "status.reuploading": "Đang tải lên lại",
  "status.restoring": "Đang khôi phục",
  "status.restoring_albums": "Đang khôi phục album",
  "status.uploading": "Đang tải lên",
  "status.uploaded": "Đã tải lên",
  "status.done": "Hoàn tất",
  "status.completed_with_errors": "Hoàn tất (có lỗi)",
  "status.skipped": "Bỏ qua",
  "status.failed": "Lỗi",
  "status.cancelled": "Đã hủy",
  "status.dry_run": "Xem trước",

  // Reclaimer pills & live progress
  "reclaim.pillDl": "Tải",
  "reclaim.pillExif": "EXIF",
  "reclaim.pillTrash": "Rác",
  "reclaim.pillUp": "Lên",
  "reclaim.prog.downloading": "Đang tải {name}",
  "reclaim.prog.exif": "Đang ghi ngày cho {name}",
  "reclaim.prog.trashing": "Đang chuyển mục đã xác minh vào thùng rác",
  "reclaim.prog.reuploading": "Đang tải lên lại {name}",
  "reclaim.prog.restoring": "Đang khôi phục album & metadata cho {name}",
  "reclaim.prog.done": "Đã xong {name}",
  "reclaim.prog.paused": "Đã tạm dừng",
  "reclaim.prog.paused_offline": "Mất mạng — đã tạm dừng an toàn",
  "reclaim.prog.stopped": "Người dùng đã dừng",

  // Auth progress & dialog filters
  "accounts.authConnecting": "Đang hoàn tất đăng nhập...",
  "accounts.authConnectedLinking": "Đã kết nối {email} — đang liên kết thư viện Photos...",
  "accounts.authNoEmail": "Đăng nhập Google xong nhưng không nhận được email.",
  "accounts.failedPrefix": "Thất bại: {list}",
  "accounts.filterJsonAccount": "Tệp tài khoản JSON",
  "accounts.filterJson": "Tệp JSON",
  "takeout.filterZip": "Tệp nén Takeout ZIP",
};

const DICT: Record<Language, Record<TranslationKey, string>> = {
  en: EN,
  vi: VI,
};

export function translateKey(
  lang: Language,
  key: TranslationKey,
  vars?: Record<string, string | number>
): string {
  const table = DICT[lang] || EN;
  let msg = table[key] ?? EN[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      msg = msg.replaceAll(`{${k}}`, String(v));
    }
  }
  return msg;
}

interface I18nContextValue {
  lang: Language;
  setLang: (l: Language) => void;
  toggleLang: () => void;
  theme: ThemeMode;
  setTheme: (t: ThemeMode) => void;
  toggleTheme: () => void;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
  tStatus: (raw: string) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<ThemeMode>(getCurrentTheme);
  const [lang, setLangState] = useState<Language>(getCurrentLang);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = lang;
    try {
      localStorage.setItem(LANG_KEY, lang);
    } catch {
      // ignore storage errors
    }
  }, [lang]);

  const setTheme = useCallback((next: ThemeMode) => {
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      // ignore
    }
    setThemeState(next);
  }, []);

  const setLang = useCallback((next: Language) => {
    document.documentElement.lang = next;
    try {
      localStorage.setItem(LANG_KEY, next);
    } catch {
      // ignore
    }
    setLangState(next);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState((prev) => {
      const next: ThemeMode = prev === "light" ? "dark" : "light";
      document.documentElement.dataset.theme = next;
      try {
        localStorage.setItem(THEME_KEY, next);
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const toggleLang = useCallback(() => {
    setLangState((prev) => {
      const next: Language = prev === "en" ? "vi" : "en";
      document.documentElement.lang = next;
      try {
        localStorage.setItem(LANG_KEY, next);
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const t = useCallback(
    (key: TranslationKey, vars?: Record<string, string | number>) =>
      translateKey(lang, key, vars),
    [lang]
  );

  const tStatus = useCallback(
    (raw: string) => {
      const normalized = raw.trim().toLowerCase();
      const key = `status.${normalized}` as TranslationKey;
      const table = DICT[lang] || EN;
      return table[key] ?? EN[key] ?? raw;
    },
    [lang]
  );

  const value = useMemo<I18nContextValue>(
    () => ({ lang, setLang, toggleLang, theme, setTheme, toggleTheme, t, tStatus }),
    [lang, setLang, toggleLang, theme, setTheme, toggleTheme, t, tStatus]
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) {
    throw new Error("useI18n must be used within I18nProvider");
  }
  return ctx;
}
