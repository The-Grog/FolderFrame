# Configuring FolderFrame

Generated video posters use the existing source `thumbnailPath` and optional
manifest; no new browser setting is required. Docker/Unraid defaults
`FOLDERFRAME_VIDEO_THUMBNAILS=true`. Set it to `false` to stop new video posters
while retaining confirmed cached posters; `FOLDERFRAME_THUMBNAILS=false` is the
master generation switch. The standalone generator accepts
`--no-video-thumbnails`; `--manifest-only` never creates previews. See the
README's generated-thumbnail section for caching, retry, and fallback behavior.

Edit `folderframe.config.json` beside `index.html`; no JavaScript edits or
build step are needed. Reload the page after saving. The app fetches this
file without using its HTTP cache on each startup.

The supplied file keeps the main gallery and embed paused in the folder grid.
The main gallery remembers preferences; the supplied embed profile does not.

`videoTranscodeFallback` accepts `"auto"` (default) or `"off"` under `defaults`,
`index`, or `embed`, with the same profile precedence as other settings. The URL
option `?videoTranscodeFallback=off` overrides the profile. Auto first tries the original video, then checks the optional
same-origin Docker service only on a decode/format error. Ordinary static hosts
need no API configuration and retain their normal unsupported-video handling.
See [Apple media compatibility](docs/APPLE_MEDIA.md).

## Start the embed playing automatically

Replace the `embed` section in the supplied file with:

```json
"embed": {
  "autoplay": true,
  "interval": 10,
  "shuffle": true,
  "rememberPreferences": false
}
```

This is a section of the file, not a standalone JSON document. Keep the other
sections and use valid JSON: double quotes, no comments, and no trailing commas.
Open `embed.html` to try it. It loads the same gallery inside an iframe using
`?profile=embed`; it does not maintain a second copy of the viewer code.

For your own iframe, point at the gallery's index URL with `?profile=embed`.
Loading the index directly without that parameter uses the `index` profile,
even if another page puts it inside an iframe. Both profiles use the same UI.

Set the same fields under `index` to change normal gallery startup instead.
Set `autoplay` to `false` to start paused in the grid when controls are enabled. Autoplay opens the full
viewer and starts the slideshow when the selected folder/view contains media;
it does not automatically descend into albums in folder mode. Use `album` or
`view: "all"` if the desired images are in subfolders.

Browser restrictions still apply to video autoplay, particularly with sound,
and fullscreen. Configuration does not bypass them or request fullscreen on
page load; use the Fullscreen or TV Mode button for a user-initiated request.

## Controls-free slideshow

Set `controls: false` in `defaults`, `index`, or `embed` (default: `true`).
For an unattended embed, replace its section with:

```json
"embed": {
  "controls": false,
  "autoplay": true,
  "view": "all",
  "interval": 10,
  "rememberPreferences": false
}
```

This is a section, not a complete configuration file. It hides the gallery
grid, title bar, navigation, progress bar, hints, native video controls, and
media-error cards. Keyboard shortcuts and photo zoom/pan are disabled.
Videos are muted in this mode; browser autoplay restrictions can still apply.
Errors in a running slideshow skip after 3 seconds. Empty libraries still show
a noninteractive message, and configuration warnings remain visible.

Controls-free mode opens the viewer even with autoplay off; use autoplay on
for an unattended slideshow. It does not change the selected album/view:
use `view: "all"` to include subfolders. Controls visibility is not saved in
browser preferences. Override with `?profile=embed&controls=0&autoplay=1`,
or use `controls=1` and reload to restore the controls.

## Add media sources

`sources` is an array of named web directories. For example:

```json
{
  "sources": [
    { "id": "photos", "label": "Photos", "path": "photos/" },
    { "id": "family", "label": "Family library", "path": "/family-media/" }
  ],
  "defaults": { "source": "photos", "interval": 5 },
  "index": { "rememberPreferences": true },
  "embed": {
    "source": "family",
    "view": "all",
    "autoplay": true,
    "rememberPreferences": false
  }
}
```

Replace example paths with directories actually served by your web server.
A Source selector appears in the gallery header when multiple sources exist.
Each source is browsed separately; All Pics searches the current source, not
all configured sources. Changing the selector reloads the gallery at the new
source root and retains the profile and other explicit URL options.

- `id`: unique letters, numbers, hyphens, or underscores; used in `?source=ID`.
- `label`: display name for the selector and root breadcrumb.
- `path`: an HTTP(S) web directory. Relative paths such as `photos/` resolve
  beside index.html; `/family-media/` resolves from the server root. Paths with
  spaces are supported. A trailing slash is added when omitted.
- `thumbnailPath` (optional): a parallel HTTP(S) directory containing WebP
  previews. It follows the same URL and CORS rules as `path`.
- `manifestPath` (optional): a served JSON index generated by
  `generate_thumbnails.py`. It follows the same URL and CORS rules as `path`;
  its adjacent chunk directory must also be served.
- `workerStatusPath` (optional): a served JSON status file from a deployment
  worker. FolderFrame polls only explicitly configured status paths; static
  hosts can omit it and behave exactly as before.
- `discoveryMode` (optional, default `"auto"`): controls how FolderFrame finds
  media. `"auto"` tries `manifestPath` first and falls back to HTML directory
  listings, `"directory"` uses directory listings without requesting a
  manifest, and `"manifest"` requires a valid published manifest and never
  attempts directory discovery. `"manifest"` requires `manifestPath`.
- `scanCache` (optional, default `false`): stores a lean parsed-directory manifest
  in browser localStorage. FolderFrame validates cached directories with an HTTP
  `Last-Modified` HEAD request and downloads/parses only changed listings. Missing
  timestamps or unavailable/invalid storage automatically fall back to full scans.
  It is ignored in strict `"manifest"` mode.

### Optional media filters

Set these options independently on an entry in `folderframe.config.json` under
`sources`. Omit them to keep all supported media visible.

```json
{
  "id": "family",
  "label": "Family",
  "path": "family-photos/",
  "manifestPath": "family-data/library.json",
  "hideLivePhotoCompanions": true,
  "minVideoDurationSeconds": 5.25,
  "maxVideoDurationSeconds": 120
}
```

- `hideLivePhotoCompanions` defaults to `false`. Set it to `true` to hide a
  `.mov` when a `.heic` or `.heif` with the same filename stem exists in that
  folder. Matching is case-insensitive. The still stays visible, as do
  standalone MOVs and MOVs that match a still only in another folder.
- `minVideoDurationSeconds` and `maxVideoDurationSeconds` each default to `0`,
  which disables that boundary. A positive minimum hides videos strictly below
  it, and a positive maximum hides videos strictly above it. Both accept finite,
  nonnegative numbers, including fractions. Enable both to keep an inclusive
  range, such as 5.25 through 120 seconds. The minimum must not exceed the
  maximum when both are enabled. The filters use the raw manifest duration,
  before badge rounding. Missing or invalid durations leave videos visible.

Directory listings provide filenames, so they can match Live Photo companions.
They do not provide video durations. Duration filtering uses the current
published manifest and leaves videos visible when discovery falls back to a
directory listing. Change any filter live in **Gallery options → Edit
configuration → Libraries**, either for this browser/session or as deployment
defaults when enabled. Use default restores the inherited value. All filters
affect album covers and counts, gallery tiles, and slideshow and Shuffle
playback. Reload after manually editing the JSON. If changed deployment defaults
conflict with saved browser duration overrides, the gallery clears the incompatible
duration overrides, uses the deployment range and retains unrelated browser
preferences. If storage is unavailable, it clears the overrides for the session
and retries the saved-value cleanup on later preference changes.

### Hidden Items

Set `"allowHide": true` on a source to enable manual hiding. The viewer's
options menu includes **Hide from gallery**, and album cards have **Hide
folder** in their overflow menu. A newly added exclusion can be undone from
the confirmation message while the hidden list remains unchanged. Folder
exclusions cover new descendants as well as existing ones. The library root cannot be
hidden.

**Gallery Options → Hidden Items** lists manual exclusions by library and
scope. **This browser** lists browser exclusions, and **Deployment defaults**
lists shared exclusions. A browser entry covered by a shared exclusion is
marked **Also hidden on all devices**. Filter the view to All, Files, or
Folders. Use Actions to copy names or relative paths,
paste a list for review, or restore selected or all entries. Use one item per
line and append `/` to folder paths. Windows-style relative paths are accepted.
Bare filenames are matched against listings already available in the browser.
When a filename has multiple matches, select its intended folder before saving.
Unresolved and invalid entries are reported. Review and save the draft to apply it.
In TV mode, Hidden Items is read-only and existing exclusions still apply.

Browser exclusions are stored separately from other preferences and are scoped
to the site's library ID and URL. Restoring ordinary preferences preserves the
hidden list. When browser preferences are disabled or storage is unavailable,
edits can be applied for the session. A rejected write preserves the previous
saved list and offers a separate session-only action. Other tabs pick up saved
browser exclusions when they change or on Refresh, preserving unsaved drafts.

A static host can supply a read-only `folderframe.hidden.json` next to
`folderframe.config.json`. Docker and Unraid keep the same file in appdata:

```json
{
  "version": 1,
  "sources": {
    "photos": {
      "files": ["Vacation/IMG_1234.JPG"],
      "folders": ["Screenshots", "Vacation/Outtakes"]
    }
  }
}
```

Use the source ID and literal relative paths with exact case. The JSON folder
array uses paths without trailing slashes. A missing file is an empty shared
list. If a list is invalid, correct it before editing. Copy or back up the JSON
to restore shared exclusions, and use Copy entire list for browser backups.
Folder unhide preserves nested folder and file exclusions. Missing or
temporarily unavailable originals keep their entries, while a rename or move
creates a different path that can be hidden separately.

Shared and browser lists are additive. An entry hidden by deployment remains
hidden after removing its browser exclusion. Shared editing is optional and
requires writable appdata and the deployment editor. Changes reach other
devices on Refresh or reload. Existing exclusions apply after editing is
disabled. Automatic duration and Live Photo filters remain separate. Hiding a
still does not reveal its automatically hidden Live Photo companion.
`folderframe.ignore` and `.frameignore` still exclude entire subtrees independently.

Hiding controls gallery visibility. Direct URLs to originals remain accessible,
and client-readable exclusion data can reveal hidden file and folder names.

### Optional generated thumbnails

For a large library, configure a parallel preview directory:

```json
{ "id": "photos", "label": "Photos", "path": "photos/", "thumbnailPath": "thumbnails/" }
```

`photos/Trips/a.jpg` maps to `thumbnails/Trips/a.jpg.webp`. FolderFrame uses
these files only for grid tiles and album covers. If a preview is absent or
fails, the original image (or normal HEIC conversion) loads automatically. The
full viewer always uses original media.

Install Pillow and run the optional helper whenever media changes:

```bash
python -m pip install Pillow
python generate_thumbnails.py photos thumbnails
```

Install `pillow-heif` too for HEIC/HEIF input. The helper preserves nested
folders, uses the first GIF frame, skips current outputs, and never modifies
originals. The output directory must be served at the configured
`thumbnailPath`; it does not need directory listings.

Recognized images are JPEG, PNG, WebP, GIF, AVIF, BMP, HEIC, and HEIF;
recognized videos are MP4, MOV, WEBM, and M4V. AVIF/BMP use browser-native
display support. WEBM/M4V follow normal HTML5 codec support, like MP4/MOV. The
thumbnail helper attempts AVIF/BMP through the installed Pillow stack and skips
an input cleanly when that environment cannot decode it.

A disk or network path such as `C:\Photos` or a UNC share cannot be scanned
directly by the browser. Map it to a web-server directory first. Sources using
`"auto"` fallback or `"directory"` discovery must provide HTML directory
listings with child links. FolderFrame ignores parent links and links outside
the directory being scanned. Strict `"manifest"` sources do not require
directory listings and work on static hosts such as GitHub Pages or Cloudflare
Pages after the generated index and media are published together.

To exclude a folder and its entire subtree, place an empty
`folderframe.ignore` file inside it. `.frameignore` is also supported when the
server exposes dotfiles. The browser scanner and `generate_thumbnails.py` use
the same rule. They also skip common OS/NAS recycle, metadata, snapshot, and
index directories; dotfiles/resource forks; and temporary, partial-download,
and backup suffixes (`.tmp`, `.part`, `.partial`, `.crdownload`, `.download`,
`.bak`, `.old`). Ordinary semantic folder names are never guessed as private.

The optional scan manifest is browser-local, capped at 5,000 recently checked
directories per source, and remains database-free. Entries include directory path
and timestamp, child folders, and media path plus available modification time,
size, and generated-thumbnail path. Clearing site storage removes it. It is most
useful when the static server returns reliable directory `Last-Modified` values;
otherwise FolderFrame deliberately performs its normal full scan.

### Optional persistent media index

For a very large tree, configure a generated index alongside optional previews:

```json
{
  "id": "photos",
  "label": "Photos",
  "path": "photos/",
  "thumbnailPath": "thumbnails/",
  "manifestPath": "folderframe-data/library.json",
  "discoveryMode": "manifest"
}
```

Create both outputs in one pass, or update only the index:

```bash
python generate_thumbnails.py photos thumbnails --manifest folderframe-data/library.json
python generate_thumbnails.py photos --manifest folderframe-data/library.json --manifest-only
```

The helper writes the small root index plus a `library.d/` directory containing
one JSON chunk per top-level media folder. Known directories are compared by
directory mtime; unchanged records are reused, while changed directories are
listed again to capture additions, deletions, and renames. The browser receives
media path, file mtime, size, and available thumbnail path without per-file
metadata requests. The output may live in Docker/Unraid appdata, but both the
JSON file and chunk directory must be readable through the web server.

The persistent index is optional optimization data, not a database. Its minimum
contract is a supported `version`, a valid root directory record, and valid
descriptors for any referenced chunks. A valid empty root is allowed. In
`"auto"` mode, missing or invalid files, unreadable chunks, and CORS failures are
logged and fall back to normal HTML directory scanning. In strict `"manifest"`
mode, those failures produce an actionable published-index error and never attempt
a directory scan. Browser `scanCache` is not read or written in strict manifest
mode; `thumbnailPath` remains independent and continues to supply previews.

While FolderFrame is actively using a published manifest, the Auto Refresh
control is hidden and the manual action is labeled **Refresh**. It
cache-busts and reloads the published index (including chunks used by the current
view), but it cannot discover files that are absent from that index. In `"auto"`
mode, Auto Refresh and the **Refresh** label return if the current scan
actually falls back to directory listings. Regenerate and redeploy `library.json`
plus `library.d/` after changing media. A scheduled helper run can keep a served
index current; the browser cannot write server appdata itself.

When `workerStatusPath` is configured, the compact gallery status can report a
server update as running, completed, completed with warnings, failed, stale, or
temporarily unavailable. A running or failed server update does not replace the
last usable manifest, so browsing remains available. An old running record is
shown only as the last reported state; FolderFrame does not infer failure from
elapsed time. Polling pauses in hidden tabs, controls-free embeds, and TV mode,
and backs off after errors. A newly observed completion offers **Reload
Library**; the browser reload happens only after that explicit action. This is
separate from the server rebuilding thumbnails and metadata.

A minimal static package has this layout:

```text
FolderFrame/
├── index.html
├── app.js
├── options.js
├── folderframe.config.json
├── photos/
├── thumbnails/              # optional
└── folderframe-data/
    ├── library.json
    └── library.d/
        └── *.json
```

Absolute HTTP(S) URLs are supported, but a different origin must permit CORS
for directory requests and fetched media such as HEIC files. Cross-origin
credentials are not sent by the app's fetch calls. HTTPS pages should use
HTTPS sources to avoid mixed-content blocking. A working local path does not
guarantee that a remote source's headers or authentication are compatible.

This configuration is publicly readable when the app is hosted publicly.
Do not put secrets in it. Source URLs with embedded credentials, query strings,
or fragments are rejected. Configuring a source does not grant access or
replace server authentication and filesystem permissions.

## Settings and precedence

The top-level sections are `sources`, `defaults`, `index`, and `embed`.
`defaults` supplies shared settings; `index` and `embed` override them.
Omitted settings retain the lower-priority value.

| Setting | Built-in default | Values |
| --- | --- | --- |
| `source` | First configured source | A configured source ID |
| `album` | `""` (source root) | Folder path within that source, e.g. `"Family/2026"` |
| `view` | `"folders"` | `"folders"` or `"all"` |
| `sort` | `"filename"` | File order: `"filename"`, `"filename-desc"`, `"oldest"`, or `"newest"` |
| `folderSort` | `"filename"` | Folder order: `"filename"`, `"filename-desc"`, `"oldest"`, or `"newest"` |
| `sortDateSource` | `"mtime"` | `"mtime"`, or `"capture"` to prefer EXIF capture date with mtime fallback |
| `autoplay` | `false` | Boolean: start slideshow and enter viewer |
| `controls` | `true` | Boolean: false opens a controls-free viewer; pair with autoplay for a slideshow |
| `showFilenames` | `true` | Boolean: show viewer filename and grid media captions |
| `showDownloadButton` | `true` | Boolean: show Download for the original served media |
| `showCopyButton` | `true` | Boolean: show Copy Image for displayed photos |
| `showExifPanel` | `true` | Boolean: offer Photo info for images with generated sidecars |
| `showGps` | `true` | Boolean: show valid sidecar coordinates in Photo info |
| `showButtonLabels` | `false` | Boolean: show text beside viewer toolbar icons |
| `interval` | `5` | Seconds: 3, 5, 10, 15, 30, 60, 300, 900, or 3600 |
| `imageMode` | `"fit"` | `"fit"` or `"original"` |
| `blurredBackground` | `"off"` | `"off"`, `"photos"`, or `"all"`. Fit-mode backdrops for photos and, in `"all"`, videos with generated posters. TV mode leaves this setting unchanged. |
| `gridDensity` | `"comfortable"` | `"compact"`, `"comfortable"`, or `"spacious"` — grid thumbnail size |
| `shuffle` | `false` | Boolean |
| `autoRefresh` | `true` | Boolean: enable automatic rescanning |
| `refreshInterval` | Index: `120`; embed: `300` | Integer seconds, 1–86400 |
| `tvMode` | `false` | Boolean: TV controls and photo-frame preset |
| `rememberPreferences` | `true` for index; `false` for embed | Boolean: read/write saved settings |

Precedence, from lowest to highest:

1. Built-in defaults.
2. `defaults` in the configuration file.
3. The selected `index` or `embed` section.
4. Saved browser preferences, when enabled.
5. Explicit URL options.

Saved preferences include album, sort, interval, image sizing, view mode, shuffle,
Auto Refresh and its interval, grid density, filename and button visibility,
Photo Info, GPS, compatible playback and all media filters. They are isolated by app location, profile, source
ID, and source URL. Slideshow play/pause itself is not saved: `autoplay`
controls startup. Source selection is represented by the URL, not saved as a
global preference. Legacy preferences are imported only for the original
Photos source in the index profile.

To ensure config changes always win over old browser preferences, set
`rememberPreferences: false` in that profile, or use `?remember=0`. This ignores
stored preferences without deleting them. Storage being unavailable in an
iframe or privacy mode does not prevent the gallery from running.

`tvMode: true` supplies fit sizing, shuffle, auto-refresh, and autoplay as a
preset. Explicit fields in the same or a higher-priority layer override those
values. For example, `?tv=1&autoplay=0` keeps TV mode but starts paused.
Setting `tv=0` disables TV mode; use the other URL options if you also want to
override shuffle or autoplay that was configured separately.

## Gallery options

Open **Gallery options → Edit configuration**. You can also open the editor
from an empty gallery. It always starts on **This browser**. The existing
sort buttons still work independently.

- **Save to this browser** stores choices in local storage for this app,
  library and profile. Only selections you make are saved. Existing preferences
  continue to work. URL options still take priority.
- **Use default** removes a single override. **Restore deployment defaults**
  clears this browser's choices for this library and profile when you save.
- **Apply for this session** appears when preferences are disabled or storage
  is unavailable. Changing **Starting album** opens the folder immediately
  unless the link specifies an album, including the root. The URL stays
  unchanged. Reloading drops session changes.
- **Deployment defaults** appears only on a supporting server with editing
  explicitly enabled and writable configuration. Static sites and older
  servers have browser preferences only. There is no FolderFrame login.
  Anyone with access to an enabled editor can change defaults for everyone.

On Docker or Unraid, enable `FOLDERFRAME_CONFIG_EDITOR=true` outside the app
and recreate the container. The default is `false`. Restrict access externally
or enable editing only while needed. Disable the switch again to keep the
saved defaults and remove write access.

Deployment edits start with the saved JSON. **Shared** sets the defaults.
**Main gallery** and **Embed** can inherit or explicitly override them, even
with the same value. For example, set Shared to 10 seconds and Embed to 30.
Set Embed to **Use default** to make it follow Shared again. A field marked
**Managed by deployment** shows the environment variable controlling it.
Clear the variable in the container settings to use the saved value.

**Libraries** edits existing libraries by ID. Renaming a library changes
its label. Paths, mounts, worker endpoints and media files stay untouched.
Before saving **Manifest only**, Options checks the selected library's index,
including external indexes. Each visible top-level folder must reference a
chunk on the index's origin, inside its directory and distinct from the index
itself. Relative, root-relative and absolute URLs work when they resolve there.
This check does not download the chunks or verify their contents.

The deployment API also checks the local index for mounted libraries. Direct
API clients must validate external indexes themselves. Directory listings
cannot filter videos by length. The thresholds remain saved if discovery
temporarily falls back to a directory listing.

Filters, gallery layout, playback preferences and sorting apply on save.
Reload for saved startup source, album, autoplay, TV mode or controls visibility.
Changing the saved starting album clears the current album link created by
gallery navigation. An explicit `?album=` link still takes priority.
If the gallery menu is hidden, open the gallery with
`?controls=1&tv=0&autoplay=0&remember=0`. If the configuration changed
elsewhere, reload and reapply your edits. Cancel discards unsaved drafts.

## URL overrides

Set `showFilenames: false` in defaults, index, or embed to hide the viewer's
filename and grid media captions. Album names, accessible media labels, and
error details remain available. This is a display preference, not a privacy
or access-control feature.
Override it with `?showFilenames=0` or `?showFilenames=1`.

Set `showDownloadButton` or `showCopyButton` to `false` under `defaults`,
`index`, or `embed` to remove either viewer action. Override them with
`?download=0/1` and `?copy=0/1`. These settings control presentation, not
access: anyone who can view a media file can still request its URL directly.
Download targets the original served file, including HEIC and video. Copy Image
places the displayed photo on the clipboard as PNG, including HEIC after browser
conversion, and is disabled for video. Browsers may open rather than save
cross-origin downloads. Image clipboard writes can require HTTPS, permission,
and CORS access when media comes from another origin.
Copy Image is disabled on ordinary `http://LAN-IP` pages because arbitrary
clipboard writes require a secure context. Serve FolderFrame through HTTPS or
use a browser-trusted localhost context.

Primary viewer toolbar buttons use icons only by default. Interval, Download,
and Copy Image stay labeled inside the right-side three-dot options menu. Set
`showButtonLabels: true` under `defaults`, `index`, or `embed` to display text
on the primary buttons. Override it with `?buttonLabels=1` or return to icons
with `?buttonLabels=0`. Tooltips and accessible names remain available.

Photo info is a desktop toolbar action and a mobile three-dot-menu item. It is
shown only for images whose manifest record has a validated `exifPath`; the
sidecar loads on demand when the panel opens. Automatic slideshow advancement
is suspended while the panel is open. Use `showExifPanel: false` or `?exif=0`
to hide the action. Use `showGps: false` or `?gps=0` to hide Location. Display
settings do not remove coordinates from served sidecars.

TV mode is not restored from saved browser preferences. Exiting fullscreen
turns TV mode off and pauses its slideshow. Explicit config tvMode defaults
or tv=1 URLs still apply on reload; use tv=0 to override them.

| URL option | Meaning |
| --- | --- |
| `profile=index` or `profile=embed` | Select startup profile; default is index |
| `source=ID` | Select a configured source |
| `album=Family/2026` | Select an album within the source |
| `view=folders` or `view=all` | Album browsing or recursive media view |
| `sort=filename`, `sort=filename-desc`, `sort=oldest`, or `sort=newest` | File order, default `filename` |
| `folderSort=filename`, `folderSort=filename-desc`, `folderSort=oldest`, or `folderSort=newest` | Folder order, default `filename` |
| `sortDate=mtime` or `sortDate=capture` | Date source used by Newest/Oldest |
| `autoplay=1` or `autoplay=0` | Start playing or paused |
| `controls=1` or `controls=0` | Show controls or use the controls-free viewer |
| `showFilenames=1` or `showFilenames=0` | Show or hide viewer filenames and media captions |
| `download=1` or `download=0` | Show or hide the original-media Download button |
| `copy=1` or `copy=0` | Show or hide the Copy Image button |
| `buttonLabels=1` or `buttonLabels=0` | Show text labels or use icon-only viewer buttons |
| `exif=1` or `exif=0` | Show or hide the Photo info action |
| `gps=1` or `gps=0` | Show or hide Location; does not change extraction |
| `interval=10` | Slideshow interval in seconds |
| `imageMode=fit` or `imageMode=original` | Initial image sizing |
| `blurredBackground=off`, `blurredBackground=photos`, or `blurredBackground=all` | Viewer backdrop mode. Video backdrops require generated posters. |
| `density=compact`, `density=comfortable`, or `density=spacious` | Grid thumbnail size |
| `shuffle=1` or `shuffle=0` | Enable or disable Shuffle |
| `autorefresh=1` or `autorefresh=0` | Enable or disable rescanning |
| `tv=1` or `tv=0` | Enable or disable TV mode |
| `remember=1` or `remember=0` | Enable or disable saved preferences |

Examples: `?profile=embed&autoplay=1&view=all` or
`?source=photos&album=test1&remember=0`. URL options select only configured
sources; they cannot inject a new source URL. Encode spaces as `%20` and
literal `&` or `#` characters as `%26` or `%23` in album names.

## Sorting defaults

Folder Sort and File Sort independently cycle `#–Z`, `Z–#`, `Date ↑` (oldest
first), and `Date ↓` (newest first). Both settings can be set under `defaults`
or overridden in `index` and `embed`. This example shows date-prefixed folders
in descending name order and photos within each folder from oldest to newest.

```json
{
  "defaults": { "folderSort": "filename-desc", "sort": "oldest" },
  "embed": { "sort": "filename", "rememberPreferences": false }
}
```

Merge these settings into your existing file to retain any custom sources.
Saved preferences override config when enabled; use `?remember=0` to test
defaults, or `?folderSort=filename-desc&sort=oldest` for explicit overrides.

`sortDateSource: "capture"` uses optional `captureDate` values from the
persistent manifest for images. Videos, images without usable EXIF dates, and
directory-only sources fall back to file modification time. The setting is
configuration/URL policy and is not stored in remembered preferences. Generate
the manifest with Pillow installed to backfill EXIF dates; `--manifest-only`
also extracts metadata. GPS extraction is on by default. Use `--exclude-gps` to
skip the GPS sub-IFD and remove previously generated GPS during a successful
scan; existing libraries need a new scan to backfill GPS after enabling it.
`--include-gps` remains accepted as an explicit form of the default. Neither
option alters EXIF in original media. `showGps:false` hides Location in the
viewer but does not remove it from sidecars.

Newest/Oldest use file modification time in the default `"mtime"` mode.
Capture mode prefers manifest EXIF capture time for images, then uses file
modification time. FolderFrame uses loaded manifest dates first and checks HTTP
`Last-Modified` when it needs a fallback. Files without usable dates sort last.
Ties use natural filename order (2 before 10).
Album folders stay first and follow `folderSort`. Folder date modes use the
directory's own modification time. Adding or removing entries can change it.
Generated manifests provide folder dates without requests to each folder.
For older manifests, rerun the generator normally to populate dates for albums
at the source root. Directory listing mode reads folders' `Last-Modified`
headers where the server supplies them. Missing dates sort last, and ties use
natural name order. Album cover selection stays filename-based. Non-shuffled
slideshows follow File Sort.

Each date lookup pass uses HEAD requests (no media bodies), up to four concurrently,
with an eight-second budget for each metadata pass. Missing, failed, blocked,
or timed-out dates sort last by name. HTTP file dates are cached in localStorage
for 24 hours, capped at 2,000 entries per app location/source. Oldest checked
entries are evicted first. Index and embed share the same source cache; other
sources use separate keys. Loaded manifest dates stay available for the current
gallery even after the HTTP cache expires. Refresh reloads the manifest and
bypasses the cache for HTTP date lookups. Name sorts skip date lookups for their
respective items.

The cache survives reloads/browser restarts, retaining dates and media URLs,
not image data. Missing dates are cached too; Refresh can retry them.
Expired entries are discarded on the next date sort, not by a background timer.
Clear site storage to remove persistent metadata. This cache is independent of
rememberPreferences and remember=0. Corrupt/denied/full storage does not prevent
sorting: a bounded in-memory cache remains available. Cache misses retain the
four-request concurrency limit and eight-second total timeout.
Cross-origin servers must permit HEAD requests and expose Last-Modified to
the browser. Copying/editing files can change their modified dates.

## Mobile and embedded layouts

No separate mobile configuration is needed. The same index/embed settings apply
on phones and desktops; layout follows the gallery viewport width (the iframe's
width when embedded). At 560 CSS pixels or less, structured phone headers apply,
Reset Zoom is hidden, and the routine grid timestamp is hidden. Scan errors remain
visible. Switching Fit/Original resets zoom and pan.

Fullscreen and video autoplay depend on browser support, user interaction, and
iframe permissions; config cannot bypass those restrictions. `controls: false`
hides the entire interface and mutes video, regardless of viewport size.

## Configuration errors

Loading deadlines and HEIC cache/queue limits are internal constants, not JSON
settings. No configuration migration is required. Deploy resilience.js with the
other app assets; see [RESILIENCE.md](RESILIENCE.md) for recovery behavior and limits.

A missing, unreadable, malformed, invalid, or timed-out config (8 seconds) causes a visible notice
and a fallback to built-in defaults (`photos/`). Correct the file and reload.
Unknown settings, invalid types, unsupported intervals, and duplicate source
IDs are rejected so misspellings are not silently accepted. Invalid URL
options are ignored with a notice; valid options still apply.

There is no in-browser config editor. Editing the JSON file changes startup
defaults; the existing controls still change the current session normally.

## Refresh frequency and long slideshows

`refreshInterval` sets automatic folder rescanning in **seconds**: index defaults
to 120 (two minutes), embed to 300 (five minutes). Allowed values are integers
from 1 to 86400. You can set this in Gallery options or the configuration file. `autoRefresh: false` disables automatic rescanning. Automatic
refresh is suspended while a published manifest is active (and while discovery
is pending); if `auto` discovery falls back to directory listings, the saved
Auto Refresh preference resumes. **Refresh** remains available for an
explicit, cache-busted manifest reload.

Set it under `defaults` for both profiles or under `index`/`embed` separately:

```json
"index": { "refreshInterval": 120 },
"embed": { "refreshInterval": 300 }
```

This is a configuration fragment; keep your other sections and settings.
Profile entries override shared defaults, including the explicit entries in
the shipped file. Choose shorter refresh periods for frequently changing media
and longer periods for stable photo-frame displays or many devices sharing one
host. Each display scans independently. Refresh still scans immediately;
returning to a visible tab also triggers a scan when Auto Refresh is enabled.

Slideshow `interval` is separate: 300, 900, and 3600 seconds appear as **5m**,
**15m**, and **60m** in the viewer. These values also work in config, saved
preferences, and the `interval` URL option. They control photo duration;
videos advance on completion during a slideshow.

Filename is now the default sort. Existing saved sort choices or explicit URL
options still take precedence; use `?remember=0` to test config defaults.

### Optional Docker Refresh endpoint

A source may advertise `refreshPath`, a same-origin HTTP(S) endpoint without credentials, query, or fragment. FolderFrame never infers this capability from `workerStatusPath`. When present on an active manifest source, **Refresh** sends a POST request for an immediate incremental server scan and follows the correlated `requestId` through worker status. The current library stays usable; a successful requested update loads automatically in Gallery, or waits until an active viewer returns to Gallery. Scheduled completions remain explicit Refresh actions. Accepted request outcomes remain queryable after later scans, coalesced client IDs resolve to the accepted request, and an ambiguous network retry reuses the same ID instead of queueing duplicate work. Static and legacy sources retain browser-side cache-busted refresh behavior.
