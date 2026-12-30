<h1>
  <a href="https://www.folderframe.com/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/images/folderframe-logo.png">
      <source media="(prefers-color-scheme: light)" srcset="docs/images/folderframe-logo-light.png">
      <img src="docs/images/folderframe-logo-light.png" alt="FolderFrame" width="360">
    </picture>
  </a>
</h1>

[**FolderFrame**](https://www.folderframe.com/) is a self-hosted photo and video
gallery that turns folders into albums—no database, no PHP, no build step. Use
it standalone or embed it in any page with a standard iframe, including a
controls-free slideshow mode for kiosks and displays.

Mount one or more media libraries on your host, then open them anywhere—digital
photo frames, tablets, wall displays, or desktop browsers. Each display can use
its own album and slideshow settings while sharing the same media.

Run FolderFrame with Docker or Unraid, or publish it with a static manifest to
GitHub Pages or Cloudflare Pages.

[Live demo](https://demo.folderframe.com/) ·
[folderframe.com](https://www.folderframe.com/)

Ready to install? See the official
[FolderFrame Deployment](https://github.com/The-Grog/FolderFrame-Deployment)
repository for Docker, Docker Compose, and Unraid options.

## Live demo

Try the [FolderFrame public demo](https://demo.folderframe.com/). GitHub Pages
cannot provide live directory listings, so the demo publishes a pre-generated
media manifest and thumbnail tree. See [resilience and testing
notes](RESILIENCE.md#optional-persistent-media-index) for why this static path
is used. The curated demo media set showcases landscapes, architecture, space, and nested albums.

Make it your own: FolderFrame is MIT-licensed, so you can edit the site and its
files, customize the branding, and adapt it to your needs. Keep the required
copyright and license notice when distributing copies (see [LICENSE](LICENSE)).

[![Donate with PayPal](https://img.shields.io/badge/Donate-PayPal-0070ba?logo=paypal&logoColor=white)](https://paypal.me/machogrog)

See the [project roadmap](TODO.md) for planned improvements to thumbnails, performance, mobile controls, and configuration. Interested in helping? Read the [contributing guide](CONTRIBUTING.md).

## Preview

Configure media paths and separate index/embed startup defaults in
[folderframe.config.json](folderframe.config.json). See the
[configuration guide](CONFIGURATION.md) for examples, including autoplay.

### Full media viewer

![FolderFrame full media viewer with slideshow, Shuffle, Fit, Full, and TV Mode controls](docs/images/folderframe-viewer.png)

Compact controls put slideshow playback, Shuffle, Fit, fullscreen, and TV Mode within reach. Controls fade during inactivity; mouse, touch, or keyboard activity brings them back.

### Photo information

![FolderFrame Photo Info panel showing capture time, camera, lens, exposure, aperture, ISO, focal length, dimensions, and location](docs/images/folderframe-photo-info.png)

For images with generated EXIF sidecars, the viewer can show capture time,
camera and lens details, exposure settings, dimensions, and—when available—GPS
coordinates. Valid coordinates link to Google Maps only after you click them;
FolderFrame does not embed a map or make a map request while displaying the
panel. Photo Info remains open and refreshes as you browse with the viewer's
arrow buttons or keyboard arrow keys, while automatic slideshow advancement is
suspended until the panel closes.

The Photo Info action is enabled by default with `showExifPanel: true`, but it
appears only when the current image has an EXIF sidecar in the generated
manifest. Set `showGps: false` to hide locations without removing GPS data from
the sidecars. See [Configuration](CONFIGURATION.md#url-overrides) for profile
and URL overrides, and [Optional generated thumbnails](#optional-generated-thumbnails)
for sidecar setup.

### Gallery and album view

![FolderFrame gallery with album cover previews, Filename sorting, and compact neutral controls](docs/images/folderframe-gallery.png)

Browse albums with cover previews and sort folders and files independently.
Folders without direct images can borrow the first usable cover found in a bounded
descendant search, which suits year/month layouts without scanning the whole tree.

### Mobile viewer and gallery

<p>
  <img src="docs/images/folderframe-mobile-viewer.png" alt="FolderFrame mobile viewer with compact touch controls and a lunar photograph" width="320">
  &nbsp;&nbsp;
  <img src="docs/images/folderframe-mobile-gallery.png" alt="FolderFrame mobile gallery with album cover previews and a two-column photo grid" width="320">
</p>

Phone-sized controls keep playback, Shuffle, interval, Fit/Original, fullscreen,
and TV Mode organized above the media. Swipe fitted photos, pinch to zoom, and
drag to pan when zoomed. The mobile gallery pairs a two-column photo grid with
album cover previews and compact browsing controls. Fullscreen availability
varies by mobile browser.

## Overview

This is a lightweight, self-hosted photo and video gallery. It can read configured
media directories dynamically from web-server directory listings or consume a
generated static manifest, so there is no database, PHP, or build step.

- **Folder-based albums:** thumbnail grid, image cover previews with folder badges, nested albums, breadcrumbs, and recursive All Pics view.
- **Flexible sorting** — Independent folder and file order by name or date, with natural name order by default and separate index/embed defaults.
- **Photos and videos:** JPEG, PNG, WebP, GIF, AVIF, BMP, and HEIC/HEIF images, plus MP4, MOV, WebM, M4V, AVI, WMV/ASF, MPG/MPEG, MKV, and 3GP/3G2 video.
- **Slideshow and TV mode:** selectable intervals, Shuffle, fullscreen, automatic rescans, and automatic skipping of failed media.
- **Responsive viewer:** compact mobile controls, pinch zoom, pan, display-only 90° rotation, and Fit/Original sizing.
- **Embeddable:** iframe example and an optional controls-free, muted-video slideshow.
- **Configurable startup:** named media sources, separate index/embed defaults, saved preferences, and URL overrides.
- **Clear feedback:** folder scan progress, thumbnail placeholders, media loading indicators, and recovery guidance.
- **Optional generated thumbnails:** serve small WebP grid/album previews with automatic original-image fallback for browser-native images; HEIC/HEIF tiles use generated previews or a placeholder, while the full viewer still opens originals.
- **Optional persistent media index:** serve a lean appdata-generated manifest so unchanged large trees open without re-downloading and parsing every directory listing.
- **Large-grid windowing:** large galleries render 100 tiles initially and keep at most 300 media tiles in the DOM while preserving the full scrollbar and media order.
- **Bounded native decoding:** JPEG, PNG, WebP, and GIF loads use a four-slot priority queue so viewer images stay responsive while large grids populate.
- **Flexible static hosting:** use live HTML directory listings or a generated manifest on hosts such as GitHub Pages and Cloudflare Pages.
- **Subtree exclusions:** place an empty `folderframe.ignore` file in any media folder to omit that folder and everything below it. `.frameignore` is also recognized when the web server exposes dotfiles.

### Ignoring folders and temporary files

Place an empty file named `folderframe.ignore` inside a media folder to exclude
that folder and its complete subtree. The live scanner notices it when the folder
is listed, and `generate_thumbnails.py` omits it from thumbnails and manifests.
`.frameignore` is an alias, but many servers hide dotfiles, so
`folderframe.ignore` is the portable choice.

FolderFrame also skips common system/recycle directories (`@eaDir`, recycle and
trash folders, `__MACOSX`, `.AppleDouble`, snapshot/index folders, and
`lost+found`), dotfiles/resource forks, and incomplete or backup suffixes such as
`.tmp`, `.part`, `.partial`, `.crdownload`, `.download`, `.bak`, and `.old`.
It does not automatically exclude normal folders named `thumbnails`, `cache`,
`private`, `originals`, or `exports`.

## Browser and mobile support

Large libraries use bounded loading, cancelled stale requests, partial-scan
recovery, and separate HEIC viewer/thumbnail caches. See [resilience and testing
notes](RESILIENCE.md) for limits, the stuck-decoder caveat, and device checks.

FolderFrame has no fixed library-size limit. Performance depends heavily on
folder count, storage speed, server directory listings, media formats, and
browser resources. For very large libraries, individual album views may perform
better than All Pics. Numeric recommendations will be added after broader
desktop, mobile, SSD, HDD, flat-folder, and deeply nested library testing.

FolderFrame is designed for modern desktop and mobile browsers, including
Chrome/Edge/Firefox and Safari. Desktop and phone layouts have been manually
tested and approved by the project owner; this is not a certified browser/version
matrix. iOS Safari and other device/browser combinations still need separate
verification, especially video playback, fullscreen, and embedded operation.

- Touch: swipe fitted photos, pinch to zoom, and drag magnified photos to pan.
- Full/TV Mode can request fullscreen, but availability depends on the browser,
  device, user interaction, and iframe permissions. If fullscreen is unavailable,
  the gallery can still run inside the page.
- Video playback depends on codecs and autoplay policy. If a browser blocks
  sound during automatic slideshow or TV playback, FolderFrame retries that
  video once muted. The next video uses the viewer's mute choice again.
  Controls-free embeds mute videos. HEIC conversion can be slow on phones.
- This is an online gallery, not an offline app. Keep the page visible for
  unattended slideshows; background or locked-device playback is not guaranteed.
- Private browsing or embedded storage restrictions may prevent preferences
  from being remembered. Explicit config and URL options remain available.

Browser-policy references: [Fullscreen API](https://developer.mozilla.org/en-US/docs/Web/API/Fullscreen_API)
and [media autoplay](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Autoplay).

## Configuration quick reference

Edit `folderframe.config.json` beside `index.html`, then reload—no server
restart is needed. This complete example keeps the main gallery interactive
and starts the embed as a controls-free slideshow including subfolders:

```json
{
  "sources": [
    { "id": "photos", "label": "Photos", "path": "photos/", "scanCache": true, "discoveryMode": "auto" }
  ],
  "defaults": {
    "source": "photos",
    "album": "",
    "view": "folders",
    "sort": "filename",
    "folderSort": "filename",
    "sortDateSource": "mtime",
    "interval": 5,
    "imageMode": "fit",
    "blurredBackground": "off",
    "shuffle": false,
    "autoRefresh": true,
    "tvMode": false,
    "autoplay": false,
    "controls": true,
    "showFilenames": true,
    "showDownloadButton": true,
    "showCopyButton": true,
    "showExifPanel": true,
    "showGps": true,
    "showButtonLabels": false,
    "gridDensity": "comfortable",
    "rememberPreferences": true
  },
  "index": { "refreshInterval": 120 },
  "embed": {
    "refreshInterval": 300,
    "view": "all",
    "autoplay": true,
    "controls": false,
    "rememberPreferences": false
  }
}
```

This is an example, not the shipped defaults: the supplied embed starts paused
with controls visible. Each source requires a unique `id`, a display `label`,
and a served web-directory `path`. Use relative paths, server-root paths,
or HTTP(S) directories—not disk/UNC paths. Cross-origin sources require
appropriate CORS headers. This file is publicly readable: never put secrets in it.

`scanCache` is an optional per-source browser manifest for large recursive trees.
When enabled, FolderFrame stores lean directory entries in localStorage and uses
directory `Last-Modified` HEAD responses to reuse unchanged listings. Servers that
do not expose a usable directory timestamp automatically receive normal full scans.
Missing, corrupt, blocked, or quota-limited browser storage also falls back safely.

Each source can set `discoveryMode` to `"auto"` (default: try a published
manifest, then directory listings), `"directory"` (never request a manifest), or
`"manifest"` (require the published manifest and never scan directories). Strict
manifest mode is intended for static hosts and ignores `scanCache`.

Each source can also opt in to hiding matching Live Photo `.mov` companions or
videos outside optional minimum and maximum lengths when manifest durations are
known. Enable `allowHide` for manual file and folder exclusions, managed in
[Hidden Items](CONFIGURATION.md#hidden-items). See the
[media filter settings](CONFIGURATION.md#optional-media-filters) for automatic rules.

Deployments that publicly serve the worker's JSON status can also set an
optional per-source `workerStatusPath`, for example
`"folderframe-data/worker-status.json"`. FolderFrame then shows a compact,
read-only update indicator and polls only that explicit endpoint. Static hosts
omit the setting and keep their existing behavior. “Updating library” reflects
a valid worker-running record; “Using published library” only describes browser
discovery. Stale or unavailable status is reported without treating the current
library as broken. A newly observed completion offers **Refresh**, which
remains an explicit browser action and never starts a server scan.
Warnings describe operations that failed during the current scan, including new
preview, metadata, and thumbnail-cleanup failures. Previously unavailable
previews skipped from the failure cache remain visible as neutral details, but
do not make an otherwise successful scan a warning. Those files may still lack
previews and are retried after their source size or modification time changes.

Put settings in `defaults` for both profiles or in `index`/`embed` to override them.

| Setting | Built-in default | Allowed values / meaning |
| --- | --- | --- |
| `source` | First configured source | A source ID from `sources` |
| `album` | `""` | Path within the source, e.g. `"Friends/2026"` |
| `view` | `"folders"` | `"folders"` or `"all"` (recursive) |
| `sort` | `"filename"` | File order: `"filename"`, `"filename-desc"`, `"oldest"`, or `"newest"` |
| `folderSort` | `"filename"` | Folder order: `"filename"`, `"filename-desc"`, `"oldest"`, or `"newest"` |
| `sortDateSource` | `"mtime"` | `"mtime"`, or `"capture"` to prefer image capture dates with mtime fallback |
| `interval` | `5` | Seconds: 3, 5, 10, 15, 30, 60, 300, 900, 3600 |
| `imageMode` | `"fit"` | `"fit"` or `"original"` |
| `blurredBackground` | `"off"` | `"off"`, `"photos"`, or `"all"` (photos and videos with generated posters) |
| `gridDensity` | `"comfortable"` | `"compact"`, `"comfortable"`, or `"spacious"` — grid thumbnail size |
| `shuffle` | `false` | Boolean |
| `autoRefresh` | `true` | Boolean: enable automatic rescanning |
| `refreshInterval` | Index: `120`; embed: `300` | Integer seconds, 1–86400 |
| `tvMode` | `false` | Boolean: fit/shuffle/auto-refresh/autoplay preset |
| `autoplay` | `false` | Boolean: enter viewer and start slideshow |
| `controls` | `true` | Boolean: false opens viewer without controls; videos are muted |
| `showFilenames` | `true` | Boolean: show viewer filename and grid media captions |
| `showDownloadButton` | `true` | Boolean: show Download for the original served media |
| `showCopyButton` | `true` | Boolean: show Copy Image for displayed photos |
| `showExifPanel` | `true` | Boolean: offer Photo info for images with generated sidecars |
| `showGps` | `true` | Boolean: show valid sidecar coordinates in Photo info |
| `showButtonLabels` | `false` | Boolean: show text beside viewer toolbar icons |
| `rememberPreferences` | Index: `true`; embed: `false` | Boolean: read/write browser preferences |

Precedence: built-in defaults → shared defaults → selected profile → saved
preferences (when enabled) → explicit URL options. The supplied config explicitly
disables remembered preferences for embed. TV mode provides a preset; explicit
settings in the same or higher-priority layer override that preset.

Saved preferences cover album, sort, interval, sizing, view, Shuffle, and Auto Refresh;
not TV mode, autoplay, controls visibility, or filename visibility.
Use `rememberPreferences: false` or `?remember=0` to ignore old preferences
without deleting them.

Hide filenames with `showFilenames: false` in defaults/index/embed, or
`?showFilenames=0` (use `showFilenames=1` to show them). Album names,
accessible labels, and error details remain available.

Download targets the original served file, not a generated thumbnail. Copy
Image places the displayed photo on the clipboard as PNG, including HEIC after
browser conversion, and is disabled for video. Set `showDownloadButton` or
`showCopyButton` to `false` under defaults/index/embed, or use `?download=0`
and `?copy=0`. Use `1` to enable either URL override. Cross-origin download
behavior and image clipboard access remain subject to browser, CORS, HTTPS,
and iframe policies.
Copy Image is disabled on ordinary `http://LAN-IP` pages because browsers allow
image clipboard writes only in secure contexts. Use HTTPS (such as a Cloudflare
Tunnel hostname) or a browser-trusted localhost context.
Primary viewer toolbar buttons are icon-only by default. Interval, Download,
and Copy Image are grouped under the right-side three-dot options menu. Set
`showButtonLabels: true` or use `?buttonLabels=1` to display text on the primary
buttons; `?buttonLabels=0` restores icons only.

Photo info appears as a desktop toolbar button and as an item in the mobile
three-dot menu. It is available only for an image whose published manifest
record includes an `exifPath`. The sidecar is fetched only when the panel opens,
not while browsing or loading thumbnails. Opening the panel suspends automatic
slideshow advancement; closing it resumes only when playback was previously
active and was not paused meanwhile. Set `showExifPanel: false` or `?exif=0`
to hide the action. Set `showGps: false` or `?gps=0` to hide Location without
removing coordinates from existing sidecars.

An iframe uses the embed profile only when its URL includes `?profile=embed`.
For example, `?profile=embed&controls=0&autoplay=1&view=all`.
Autoplay uses the selected folder's files; choose `view: "all"` for subfolders.
To restore the controls, use `controls=1`. Browser video-autoplay and fullscreen
restrictions still apply. See [CONFIGURATION.md](CONFIGURATION.md) for source
examples, all URL aliases, validation rules, and full precedence details.

## Gallery options

Open **Gallery options → Edit configuration** to change sorting, slideshow
preferences, visibility, refresh timing and media filters for this browser.
Static sites work without a backend. Compatible deployments can opt into
**Deployment defaults** with `FOLDERFRAME_CONFIG_EDITOR=true`. Anyone with
WebUI access can then change the saved configuration. See
[Gallery options](CONFIGURATION.md#gallery-options) for setup and recovery.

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

## Hosting requirements

Browsers restrict directory scanning when a page is opened with the
file:// protocol. The gallery must be served over HTTP or HTTPS by a web
server that provides directory listings for photos/ and its subfolders.

### Project layout

The photos/ folder included in the GitHub repository contains test photos and
videos for checking various supported media formats. These sample files are
not required to use FolderFrame; replace them with your own media or configure
a different source folder.

Keep the files arranged like this:

    FolderFrame/
    ├── index.html
    ├── embed.html       # Optional iframe example
    ├── docs/images/
    │   └── folderframe-logo.png
    ├── styles.css
    ├── app.js
    ├── options.js
    ├── resilience.js
    ├── settings.js
    ├── folderframe.config.json
    ├── vendor/          # Decoder, license texts, corresponding sources
    ├── THIRD_PARTY_NOTICES.md
    ├── generate_thumbnails.py  # Optional helper
    └── photos/
        ├── photo1.jpg
        ├── photo2.heic
        ├── video1.mp4
        ├── Family/
        │   ├── birthday.jpg
        │   └── 2026/
        │       └── vacation.jpg
        └── Vacations/
            └── OBX/
                └── beach.jpg

Subfolders under photos/ automatically appear as albums.

### Option 1: Quick local test with Python

Python’s built-in HTTP server is the easiest way to test or use the
gallery on a local machine.

1.  Open a terminal in the FolderFrame project directory.

Example:

    cd /home/grog/projects/FolderFrame

2.  Start the server:

    python3 -m http.server 8000

3.  Open a browser on the same computer and visit:

    http://localhost:8000

4.  To access it from another device on the same LAN, use the server’s
    LAN IP:

    http://SERVER-IP:8000

For example, if the server is 192.168.1.50:

    http://192.168.1.50:8000

Python’s built-in server automatically provides the directory listings
the gallery needs, including listings for nested album folders.

Stop the Python server with Ctrl+C.

NOTE: Python’s built-in server is excellent for testing and trusted
local-network use. For a permanent installation, use any static web
server that can provide directory listings.

### Option 2: Web server or Unraid

FolderFrame is not tied to a specific web server. Caddy, NGINX, lighttpd,
Apache, and similar static servers are suitable when HTML directory browsing
is enabled for the media folders. On Unraid, use any suitable
web-server container and map the FolderFrame directory into its web root.

The web root should contain:

    index.html
    styles.css
    app.js
    options.js
    resilience.js
    settings.js
    folderframe.config.json
    vendor/heic-to-1.5.2/heic-to.js
    vendor/heic-to-1.5.2/licenses/ and source/ (copy the whole vendor directory)
    THIRD_PARTY_NOTICES.md
    docs/images/folderframe-logo.png
    photos/

Configure the server to return a browsable directory listing for photos/
and every nested folder beneath it. The exact setting may be called
directory listing, directory browsing, autoindex, or indexes depending on
the server. FolderFrame only requires normal static-file serving plus
those directory listings; it does not require PHP, a database, or a
server-side application.

On Unraid, map the FolderFrame project directory to the container’s web
root, enable directory listings for photos/, and restart the container.
Consult the selected container or web server’s documentation for its
specific configuration syntax.

Test directory listing directly by visiting:

    http://SERVER-IP:PORT/photos/

You should see a server-generated list of the files and folders in
photos/.

Then open:

    http://SERVER-IP:PORT/

to use the gallery.

## Organizing media

### Supported media

Add or remove files directly inside photos/ or any album subfolder.

The gallery recognizes:

Images: .jpg .jpeg .png .webp .gif .heic .heif

Animated and static GIF files are displayed directly by the browser and
participate in slideshows like other images.

Browser-native images: .jpg .jpeg .png .webp .gif .avif .bmp

Converted images: .heic .heif

Videos: .mp4 .mov .webm .m4v .avi .wmv .asf .mpg .mpeg .mkv .3gp .3g2

AVIF and BMP display when the browser supports them. WEBM and M4V use normal
HTML5 video playback and remain codec-dependent, like MP4 and MOV.

Native playback depends on the browser's support for both the container and its
codecs. The Docker image can stream an H.264/AAC version through FFmpeg. In the
viewer, choose **Try compatible playback** from **Viewer options** if the
original plays without a picture. On static hosts, use **Open original** from
the playback error panel to open the file in a local player.

### Albums

Create folders inside photos/ to create albums.

Example:

    photos/
    ├── Family/
    ├── Kids/
    └── Vacations/
        ├── OBX 2026/
        └── Disney/

Folders appear as album cards. Albums can contain additional subfolders.

Use the breadcrumb at the top of the gallery to move back through the
album hierarchy.

### Refreshing

Open the gallery’s three-dot menu and choose **Refresh** to scan
immediately. While FolderFrame is actively using a published manifest, the
periodic Auto Refresh control is hidden and the manual action becomes **Reload
Library**. In `"auto"` discovery mode, Auto Refresh returns if the current scan
actually falls back to directory listings.

When Auto Refresh is enabled, the current folder is rescanned at the configured refreshInterval
(default: two minutes for index, five minutes for embed). The gallery also rescans when you return to the browser tab.

This means newly added or removed media can appear without manually
rebuilding anything.

### HEIC / HEIF support

FolderFrame first attempts native HEIC/HEIF display. Browsers without compatible
native support fall back to the bundled heic-to 1.5.2 decoder, loaded only when
needed. Copy the entire `vendor/` directory and `THIRD_PARTY_NOTICES.md` when
installing the app; it contains the separate decoder, licenses, and sources.

The gallery also performs content-aware handling for files whose
extension does not match their actual contents. For example, a file
named:

    IMG_3954.heic

that actually contains JPEG data can be recognized and displayed as JPEG
rather than incorrectly being sent through the HEIC decoder.

Some Apple Live Photo motion components are QuickTime/HEVC videos even when
their files are named `.heic` (this can occur in exported or mounted Immich
libraries). FolderFrame detects the container from bytes it already downloads
and routes that file through the video viewer instead of `heic-to`. Safari and
other HEVC-capable environments may play it; Chrome, Firefox, and some Windows
systems may show a specific unsupported Live Photo motion message. Open original
or use the matching still image if optional video fallback is unavailable. For
separate `.mov` companions, the [optional source filter](CONFIGURATION.md#optional-media-filters)
can hide clips that have a same-stem `.heic` or `.heif` in the same folder.

HEIC conversion happens in the viewer only. Grid tiles and album covers use
generated thumbnails or placeholders, avoiding full-image conversion while scrolling.

Videos always try the original first. Official Docker deployments can stream
unsupported video through FFmpeg as H.264/AAC without modifying originals or
permanently storing converted movies in the media library or appdata. Static
hosting remains supported without that optional service. Transcoded playback
is sequential; arbitrary seeking is not supported. See [Apple media details](docs/APPLE_MEDIA.md)
for failure triggers, configuration, resource usage, and current limitations.

## Gallery controls

### Grid and album view

View, sorting, and grid-density buttons remain directly accessible. Auto Refresh
and Refresh live in the gallery’s three-dot menu. In the
viewer, Shuffle means shuffle is enabled and Shuffle Off means it is disabled.

### Sorting

Folder Sort and File Sort each cycle through `#–Z`, `Z–#`, `Date ↑` (oldest first),
and `Date ↓` (newest first). The controls move into Gallery Options when space
is tight. Folder Sort appears when the gallery shows album cards. Album cards
stay ahead of files. Non-shuffled slideshows follow File Sort.

Folder dates use the folder's modification time. File dates use modification
time by default. Set `"sortDateSource": "capture"` to prefer each image's EXIF
capture date when available in a generated manifest. Both date sorts put items
with missing dates last. Ties use natural name order.

Set `folderSort` and `sort` independently in `folderframe.config.json` under
`defaults`, `index`, or `embed`. Both accept `filename` (the default),
`filename-desc`, `oldest`, and `newest`. Saved preferences win when enabled.
Use `?folderSort=filename-desc&sort=oldest` for explicit overrides or
`?remember=0` to test config defaults.
Use `?sortDate=mtime` or `?sortDate=capture` to override the configured date
source. This policy is not saved as a user preference; configuration and the URL
remain authoritative.
File sorting uses the loaded manifest dates first. When those dates are
unavailable, bounded HEAD lookups check `Last-Modified` and cache results for 24
hours in localStorage. Loaded manifest dates remain available after the HTTP
cache expires.
The cache is capped at 2,000 entries per app/source, evicting oldest checked
entries first. It survives reloads and browser restarts when storage is available;
blocked/full storage falls back to a bounded in-memory cache. It is separate
from remembered preferences, so remember=0 does not disable this metadata cache.
Cached media URLs and dates remain on the device until replaced, evicted, or
site storage is cleared; expired entries are discarded when date sorting runs.
Name sorts skip date lookups for their respective items.
See CONFIGURATION.md for examples and server requirements.

### Optional scan manifest

Add `"scanCache": true` to a source to cache its parsed directory listings in the
current browser. Each lean manifest entry records the directory path and timestamp,
child folders, and media path plus available modification-time, size, and generated-
thumbnail-path fields. FolderFrame still performs a lightweight HEAD validation for
each visited directory; only changed listings need to be downloaded and parsed again.
This remains database-free and requires no PHP, worker, or writable server directory.
If directory `Last-Modified` is absent or unreliable, leave the option off or allow
FolderFrame to fall back to its normal full scan automatically. Clearing site data
removes the browser manifest; FolderFrame rebuilds it on the next scan.

### Optional persistent media index

For very large or Immich-mounted trees, `generate_thumbnails.py` can also write a
lean, chunked JSON index to a writable appdata directory. The browser reads this
ordinary static file instead of walking every directory listing:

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

Generate thumbnails and the index together:

```bash
python generate_thumbnails.py photos thumbnails --manifest folderframe-data/library.json
```

Thumbnail-only runs store successful path, byte-size, and nanosecond-mtime
signatures in `thumbnails/.thumbnail-cache.json` by default. Use
`--thumbnail-cache folderframe-data/thumbnail-cache.json` to place this
persistent cache elsewhere. This makes reused WebP previews safe when a mount
is repointed at different media under the same paths. Existing previews with a
matching trusted metadata signature can seed this cache; other previews are
reconciled once.

Or update only the index:

```bash
python generate_thumbnails.py photos --manifest folderframe-data/library.json --manifest-only
```

The helper stores path, modification time, size, and optional thumbnail,
`captureDate`, `exifPath`, and video `duration` fields, with one chunk per
top-level folder. Duration is a positive number of seconds and is emitted for
recognized videos when `ffprobe` can read it. The grid formats
this manifest value as a compact duration badge without requesting video
metadata in the browser.
Capture dates are integer Unix milliseconds. Full allowlisted EXIF summaries
stay in `exif.d/` beside the manifest rather than being inlined:

```json
{
  "cameraMake": "Example",
  "cameraModel": "Camera X",
  "lensModel": "Prime 50",
  "exposureTime": 0.008,
  "fNumber": 2.8,
  "iso": 200,
  "focalLength": 50,
  "imageWidth": 4032,
  "imageHeight": 3024,
  "orientation": 1,
  "captureDate": 1789221600000,
  "captureDateDetails": {
    "source": "DateTimeOriginal",
    "raw": "2026:09:12 14:00:00",
    "timezoneOffsetRaw": "-04:00",
    "timezoneOffset": "-04:00",
    "utcAssumed": false
  },
  "gps": { "latitude": 40.7, "longitude": -74.0 }
}
```

Missing fields are omitted. A sidecar is written only when usable allowlisted
EXIF exists; original dimensions alone do not qualify. Date priority is
DateTimeOriginal, DateTimeDigitized, then DateTime. Valid matching offset and
subsecond tags are honored. Without a usable offset, camera wall-clock time is
interpreted as UTC solely for deterministic sorting and `utcAssumed` is
recorded.

The first run backfills metadata even for current thumbnails. Later runs reuse
a private path/size/mtime signature cache, including remembered no-EXIF and
unavailable-duration results, and repair missing sidecars without reopening
unchanged originals. An unchanged video with an unavailable duration is not
probed repeatedly; change the source file or remove
`exif.d/.metadata-cache.json` to retry. A run made without `ffprobe` is retried
automatically after `ffprobe` becomes available.
`--manifest-only` also performs metadata extraction when Pillow is installed;
without Pillow it reports that image EXIF is unavailable and still produces
the manifest, including video durations when `ffprobe` is available. Duration
unavailability is optional metadata and does not turn a successful scan into a
warning.

After a complete source walk, the helper removes orphaned generated `.webp`
previews and empty preview directories beneath the configured thumbnail root.
It never follows thumbnail symlinks or deletes non-WebP files. Any directory
enumeration or source-stat error suppresses pruning for that run, retaining
uncertain previews. Decode failures still report normal preview warnings but do
not block pruning of unrelated confirmed orphans. Originals remain read-only.



GPS extraction is enabled by default. Existing libraries need one new scan to
backfill coordinates. Pass `--exclude-gps` to skip the GPS sub-IFD and remove
previously generated GPS fields during a successful scan; `--include-gps`
remains an explicit compatibility alias for the default. Changing this policy
invalidates the private metadata cache but does not regenerate thumbnails.
Generator options affect only FolderFrame-owned sidecars and never strip or
modify EXIF in original media. The viewer's `showGps`/`?gps=` option only hides
Location and is not a metadata-removal or access-control mechanism.

Photo info displays only validated fields from the sidecar. Camera capture time
is shown as the recorded wall-clock value. A valid recorded offset is retained;
offset-free EXIF is labeled **Timezone unknown** rather than being converted to
the browser timezone. No maps, reverse geocoding, or external requests are made.

Later runs stat known directories and only re-list subtrees whose directory
mtime or generated metadata changed. The manifest and its adjacent `library.d/`
and `exif.d/` directories must be served as static files.

`"auto"` mode reports an unusable index in the console and falls back to normal
directory scanning. `"manifest"` mode instead shows a clear published-index error
and never attempts directory discovery, making it suitable for GitHub Pages,
Cloudflare Pages, and other static hosts. A valid empty index is accepted.
Browser `scanCache` is ignored in strict manifest mode, while `thumbnailPath`
continues to work normally.

In strict manifest mode the control reads **Refresh**. It cache-busts and
reloads the published index, but new media appears only after regenerating and
redeploying `library.json`, `library.d/`, and `exif.d/`. The browser never writes server
appdata itself; run the helper manually or on a schedule.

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
    ├── library.d/*.json
    └── exif.d/**/*.json
```

The sticky gallery header keeps navigation available while the grid scrolls. A
single root control combines the FolderFrame logo and source name, followed by
a plain blue-chevron breadcrumb and an unboxed album/file count. Parent folders remain
clickable and the current folder uses stronger text. Click or tap the combined root control to return to the current
source’s top-level gallery. On narrow screens, middle breadcrumb segments
collapse to an ellipsis while the source, last ancestor, current folder, and
count remain visible. View, sort, thumbnail density, and Reload use separate
glow-only controls whenever the complete header fits one row. As space narrows
they move progressively into the three-dot menu, keeping the header on one line
and Options anchored at the right edge. Grid and viewer headers use the same two
tight translucent pills: one around the left identity/path cluster and one around
the right controls, with no empty full-width capsule. The viewer uses the
FolderFrame brand icon to return to the grid and the same glow-only interaction
states.

Album tiles select the first eligible image or video poster in natural filename
order, regardless of the selected sort (2.jpg before 10.jpg). Videos require an
explicit valid manifest `thumbnailPath`; a configured thumbnail directory alone
does not prove a poster exists. Direct-child candidates take precedence over a
bounded descendant search (four levels, twelve listings). Failed or timed-out
covers advance to another candidate, up to eight candidates per card. Native
image thumbnails may fall back to their original image; HEIC and video posters
never load the original for a cover. Album covers never create preview videos.
A blue folder badge and album name distinguish cards from media tiles. If no
usable cover is found, the folder icon remains and the album stays accessible;
video-only albums are not treated as empty.

Previews load near the visible grid, with up to three album-preview jobs.
HEIC/HEIF album covers use generated WebP previews when present and otherwise
retain the folder placeholder, avoiding full-file browser conversion in the grid.
Use Refresh to reselect covers after changing files inside albums;
unchanged background refreshes keep existing tiles. There is no cover.jpg
override yet.

Large galleries render incrementally in 100-item batches. Once browsing moves
through more than 300 items, distant media tiles are replaced by measured grid
space. Overlapping tiles are retained across normal window shifts, so loaded
images and observers are not needlessly recreated while scrolling. The full
media list and viewer order remain intact. Confirmed-empty album directories are hidden; unavailable
directories remain visible so a temporary server problem is not mistaken for
an empty album. A Back to Top button appears after scrolling. Home, End,
Page Up/Down, and Arrow Up/Down always scroll the gallery after focus changes.

#### Optional generated thumbnails

For large libraries, each source may point to a parallel directory of small
WebP previews:

```json
{ "id": "photos", "label": "Photos", "path": "photos/", "thumbnailPath": "thumbnails/" }
```

FolderFrame maps `photos/Family/image.jpg` to
`thumbnails/Family/image.jpg.webp`. Generated previews are used only in the
grid and for album covers. Missing or invalid previews fall back to the original
for browser-native images. HEIC/HEIF tiles instead keep their HEIC or album
placeholder so large libraries do not run `heic-to` for every visible tile.
Opening a HEIC/HEIF file still performs the full viewer conversion and container
reclassification path.

Generate or refresh the parallel tree locally with Pillow:

```bash
python -m pip install Pillow
python generate_thumbnails.py photos thumbnails
```

Install `pillow-heif` as well to generate previews for HEIC/HEIF files. The
script also attempts AVIF and BMP through the installed Pillow stack and skips
unsupported formats cleanly. It preserves subfolders, uses the first GIF frame,
skips current outputs, and never modifies originals. Run it again after adding
or changing media.

With FFmpeg installed, the same scan generates one WebP poster per supported
video when it can decode a frame. `Family/clip.mov` maps to
`thumbnails/Family/clip.mov.webp`, published through the existing manifest
`thumbnailPath`. Posters preserve orientation and aspect ratio, never upscale,
and use `--size` and `--quality`. Extraction runs sequentially with one FFmpeg
thread and a 30-second budget per video. The generator publishes one validated
poster atomically.

For a known duration, a new poster starts 25% into the video, capped at 10
seconds. Thumbnail-only scans use FFprobe when a poster needs generating.
This probe shares the 30-second budget and is skipped for cached posters
and cached failures. With no usable duration, extraction starts at one
second. If extraction fails, it tries frame zero. If the initial frame is
nearly black, it tries one later seek, 10 seconds further in or 75% into the
video, whichever comes first. For unknown durations the later seek is at 10 seconds. A failed retry
keeps the first valid frame, and a video with two black candidates still gets
a poster. The check uses a 32 × 32 grayscale sample and retries only when at
least 97% of samples are at or below 16 and the average is at or below 18
on a 0–255 scale. Requiring almost the whole frame to be dark helps preserve
night footage with visible detail and clips with black bars.

The grid displays the poster with the play/duration badges. Missing or broken
posters fall back once to the bounded browser video preview. Opening a tile
still plays the original video.

Video posters default on in Docker/Unraid, including existing installs without
the new variable. Set `FOLDERFRAME_VIDEO_THUMBNAILS=false` (Unraid: **Video
Thumbnails**) to stop new posters while continuing image thumbnails. Confirmed
cached posters for unchanged videos are retained. The master
`FOLDERFRAME_THUMBNAILS=false` disables all generation; `--manifest-only` never
generates posters. Standalone users can pass `--no-video-thumbnails`.

First scans take longer. Subsequent scans reuse posters by source size/mtime
and generation settings/revision. The improved frame selection keeps existing
poster and failure caches valid. It applies when a video is new or changed, a
poster is missing, or existing rules call for regeneration, such as a change in
size or quality. Failed attempts are cached. Later unchanged failures are
informational. To retry, change the source/settings or remove its
entry from the failure cache (default `thumbnails/.thumbnail-failures.json`;
Docker: `/config/folderframe-data/thumbnail-failures.json`). Missing FFmpeg is
reported once per scan without counting each video as a failure; installing it
allows backfill on the next scan. Existing generated/reused/failure status
counters include image thumbnails and video posters. Originals remain read-only.

The official Docker and Unraid deployment generates persistent thumbnails in
the configured appdata directory by default. It processes media in the
background, skips current previews, safely prunes old cache entries after a
complete scan, and keeps the mounted originals read-only. Plain Docker and
Docker Compose controls are documented in the
[FolderFrame Deployment repository](https://github.com/The-Grog/FolderFrame-Deployment).
Thumbnail failures are cached by relative path, size, and modification time, so
an unchanged corrupt or unsupported image is not retried every scan. Replacing
or modifying the source automatically makes it eligible for another attempt.
Preview failures are warnings: a successfully written media manifest remains a
successful scan.

-   The site opens in the thumbnail grid by default; configured autoplay opens the viewer.
-   Click a photo or video to open the full viewer.
-   Click an album card to enter that folder.
-   Use the breadcrumb to navigate back through albums.
-   Open the three-dot gallery menu for Refresh and
    Auto Refresh.
-   Toggle “By Folder” / “All Pics” to switch between album browsing and
    recursively showing media from the current folder and its subfolders.

### Viewer navigation

-   Left Arrow button: previous media
-   Right Arrow button: next media
-   Keyboard Left Arrow: previous media
-   Keyboard Right Arrow: next media
-   Gallery button: return to the thumbnail/album grid
-   Press G or Escape to return to the thumbnail/album grid

### Slideshow

-   Click Play / Pause to start or stop the slideshow.
-   Press Space to start or pause when focus is on the viewer background.
-   Available intervals are: 3 seconds 5 seconds 10 seconds 15 seconds
    30 seconds 60 seconds 5 minutes 15 minutes 60 minutes

### Shuffle

-   Click Shuffle to toggle randomized slideshow progression.
-   Press S while in the full viewer to toggle Shuffle.
-   Shuffle visits every file in the current gallery before repeating. Previous walks back through a rolling 100-item history, and Next replays that history before drawing another unseen file.
-   Manual Previous/Next navigation remains available.

### Loading feedback

Folder scans show a scanning/refreshing message; recursive scans report folders
checked and files found (not a percentage). Existing tiles stay visible while
refreshing, and unchanged refreshes do not recreate them. Thumbnail placeholders
clear when previews load, or show Preview unavailable on failure.
The viewer indicates Loading image, Preparing HEIC image, or Loading/Buffering
video until ready. Empty folders and scan failures have separate messages.
Controls-free slideshows hide loading indicators. Reduced-motion preferences
are respected. These indicators do not reduce the original download/decode cost.

### Zoom, pan, and mobile layout

Swipe left/right on a fitted, unzoomed photo to browse. Once zoomed or panned,
dragging pans instead; pinch gestures, short taps, and vertical swipes do not
change photos. Swiping does not control videos or controls-free embeds.
Returning to Gallery restores the scroll position of the originally opened
tile and briefly highlights it. If refreshed content moved the tile, it is
scrolled into view; if removed, the saved scroll position is used instead.

At narrow widths, the combined logo/source control and complete breadcrumb stay
left-aligned while status and primary controls wrap together on the right. Middle
breadcrumb segments collapse when necessary. Auto
Refresh and manual reload remain in the three-dot menu. Routine timestamps are
hidden while scan errors remain visible. The viewer uses compact wrapping
controls for Gallery, playback, Rotate, Fit/Original, Full, and TV Mode. Reset Zoom is hidden
at this width. To reset a magnified photo, switch Fit/Original; switch back to
Fit if needed. Wider headers keep compact controls and wrap to use available space.
The sizing button shows an icon with Fit or Original; Full toggles fullscreen.
Long album breadcrumbs collapse their middle segments. Use the
arrow buttons to change media; drag on a zoomed photo to pan it.
The grid scrolls vertically, with a content-sized header and visible filenames.
Photo pinch gestures zoom the image; page zoom remains available outside the photo.
Controls suppress browser double-tap zoom so rapid taps on navigation buttons
do not magnify the page. Pinch calculations use the stationary viewport to avoid
feedback flicker. On desktop, long filenames truncate to leave room for controls;
controls still wrap when the window is too narrow to fit them.

Photos support:

- Mouse-wheel zoom and touch pinch-to-zoom.
- Mouse/finger dragging to pan.
- Rotate advances the displayed photo 90 degrees clockwise without changing the original file.
- Reset Zoom on wider layouts.
- Escape returns from the viewer to the thumbnail/album grid.

### Image sizing

Use the image sizing button to switch between:

    Original Size
    Fit Screen

The selected mode is remembered by the browser. Press Enter when focus is on the
viewer background to switch between Fit Screen and Original Size. Enter and
Space activate the focused button when you navigate the controls with Tab.

To fill unused space in Fit Screen, choose **Gallery Options → Slideshow →
Blurred background**. It defaults to **Off**, including in TV mode. **Photos
only** uses the displayed photo. **Photos and videos** also uses available
generated video posters. Videos without a usable poster keep the plain
background. Original Size keeps the plain background as well.

Enable it for this browser in Options, or set `"blurredBackground": "photos"`
or `"all"` in configuration defaults, `index`, or `embed`. Use
`?blurredBackground=off|photos|all` to override the setting for a link.
Rendering a static backdrop can affect performance on lower-powered devices.

### Fullscreen

Use the Full button (beside TV Mode), or press F
in the full viewer, to enter or leave browser fullscreen.

Download requests the original served file. Copy Image puts the displayed photo
on the clipboard as PNG and is unavailable for video.
They can be hidden independently in configuration and are convenience controls,
not access restrictions.

While viewing media, controls and the mouse cursor fade after
approximately 3 seconds of inactivity. Mouse, touch, or keyboard
activity brings them back.

### TV / photo-frame mode

TV Mode is intended for a television, wall display, tablet, or other
dedicated photo-frame screen.

Enabling TV Mode:

- Switches images to Fit.
- Enables Shuffle and Auto Refresh.
- Starts the slideshow.
- Attempts to enter browser fullscreen.

Press T in the full viewer to toggle TV Mode.

Exiting fullscreen turns TV Mode off and pauses its slideshow. TV Mode is
not saved in browser preferences; explicit tvMode config or tv=1 URL defaults
still apply on reload. Use tv=0 to override those defaults.

Browsers generally require a user gesture before true fullscreen is
allowed, so automatic URL startup can configure TV behavior but may not
be able to force fullscreen by itself.

### Large-library cache reuse

Thumbnail validation records are retained for every generated image thumbnail and
video poster; there is no fixed entry cap. Existing JSON caches remain compatible.
Previously discarded records may require a one-time regeneration, especially for
video posters, before subsequent scans can reuse them reliably. Do not delete
working caches as part of the upgrade.

Unchanged thumbnail, failure, and metadata caches and manifest files are not
rewritten. Cache `updatedAt` and manifest `generatedAt` timestamps change only when
the corresponding file is published; use worker status for the latest scan time.
Worker status still updates after every run, including runs with no media changes.
Changed files are replaced atomically. A one-entry cache change still rewrites that
JSON cache; this is not an in-place record store. The worker still loads caches and
checks source files, so very large libraries require adequate RAM and scan time.
Records for unvisited sources are retained when discovery is incomplete; complete
scans remove obsolete records and safely reconcile orphaned thumbnails.

## About FolderFrame

**About FolderFrame** is the last item in the gallery and viewer options menus,
including on mobile. It shows the installed build's version, a short description,
and links to folderframe.com, GitHub, and that version's release notes. Photo Info
remains a separate action, and scan statistics stay in the library-status area.
The dialog supports keyboard focus containment, Escape, and focus restoration;
viewer playback pauses while it is open and resumes its previous state on close.

**Copy version info** includes only the release and available public app/deployment
revisions. It excludes media names, paths, GPS, configuration, and browsing state.
On plain HTTP or when clipboard permission is denied, a selectable text field
provides manual copying.

The client reads the local `build-info.json` on demand and never queries GitHub's
latest release to infer what is installed. Missing, invalid, or unavailable build
metadata displays **Development / unknown version** without affecting browsing.
Docker publication stamps the resolved release and revisions. Pages stamps its
checked-out commit and exact release tag, when available. To rebuild the demo
after publishing a release, run **Deploy FolderFrame demo** from `main` with
`source_ref` set to that release tag. Running from `main` respects the existing
Pages environment policy; the app assets still come from the selected tag.
Untagged demo commits remain explicitly unversioned.

For a manually hosted copy, deploy `about.js` and `build-info.json` with the other
app assets. To attach the identity of a **clean, verified release checkout**, run
this before uploading (replace the example tag with the tag checked out):

```bash
python scripts/write_build_info.py --version v1.2.3 --revision "$(git rev-parse HEAD)"
```

Omit `--version` for a development checkout. The supplied source file is deliberately
unversioned; a downloaded source archive is not automatically a stamped deployment.
Do not label modified files as an unchanged published release.

## Saved settings

The gallery stores preferences in the browser’s localStorage.

Saved settings include the current album, sorting, slideshow interval, image
sizing, folder/All Pics view, Shuffle, and Auto Refresh.

These preferences are local to that browser/device.

Preferences are now separated by app location, source, and index/embed profile.
The supplied embed profile ignores saved preferences. Use rememberPreferences
in folderframe.config.json or the remember URL option to control persistence.
See [CONFIGURATION.md](CONFIGURATION.md) for settings and precedence.

## URL options

The gallery supports URL query parameters, which are useful for
bookmarks and dedicated displays.

Supported options:

    profile=index or profile=embed
        Select the configuration profile (index by default).

    source=ID
        Select a source defined in folderframe.config.json.

    remember=0 or remember=1
        Ignore or use saved browser preferences.

    imageMode=fit or imageMode=original
        Override the initial image sizing mode.

    blurredBackground=off or blurredBackground=photos or blurredBackground=all
        Fill unused viewer space in Fit mode. Off disables the backdrop, photos
        enables it for photos, and all also uses available video posters.

    density=compact, density=comfortable, or density=spacious
        Override the grid thumbnail size.

    album=FOLDER
        Open a specific album path.

    interval=SECONDS
        Set slideshow interval.
        Valid values: 3, 5, 10, 15, 30, 60, 300, 900, 3600

    shuffle=1 or shuffle=0
        Enable or disable Shuffle.

    autorefresh=0 or autorefresh=1
        Disable or enable Auto Refresh.

    view=all
        Show media in the selected folder and all its subfolders.

    view=folders
        Show the normal folder/album view.

    sort=filename, sort=filename-desc, sort=oldest, or sort=newest
    folderSort takes the same values for folders.
        Choose media order (Filename by default).

    autoplay=1 or autoplay=0
        Enter the viewer and start slideshow playback, or start paused in the grid.

    download=1 or download=0
        Show or hide the Download button.

    copy=1 or copy=0
        Show or hide the Copy Image button.

    buttonLabels=1 or buttonLabels=0
        Show text labels or use icon-only viewer buttons.

    exif=1 or exif=0
        Show or hide the Photo info action.

    gps=1 or gps=0
        Show or hide Location in Photo info; sidecar extraction is unchanged.

    tv=1 or tv=0
        Enable TV/photo-frame behavior:
        Fit Screen + Shuffle + Auto Refresh + slideshow playback.
        Use tv=0 to disable TV mode; explicit URL options override the preset.

Examples:

Open the Family album:

    http://SERVER-IP:PORT/?album=Family

Open a nested album:

    http://SERVER-IP:PORT/?album=Vacations/OBX%202026

Start a shuffled 10-second slideshow:

    http://SERVER-IP:PORT/?autoplay=1&shuffle=1&interval=10

Start TV/photo-frame mode:

    http://SERVER-IP:PORT/?tv=1&interval=10

Open an album directly in TV mode:

    http://SERVER-IP:PORT/?album=Family&tv=1&interval=10

Replace SERVER-IP:PORT with the actual address of the machine hosting
the gallery.

## Embedding FolderFrame

FolderFrame can be embedded in another site with a standard iframe. This
keeps its controls, styles, slideshow, and media handling isolated from the
host page. The included embed.html file is a complete responsive example.

Basic embed:

For a controls-free slideshow, set these fields in the config file's `embed`
section (keep your other sections):

```json
"embed": {
  "controls": false,
  "autoplay": true,
  "view": "all",
  "interval": 10,
  "rememberPreferences": false
}
```

`controls` defaults to `true` and also works under `defaults` or `index`.
False hides all viewer controls, the grid, progress, and media-error cards;
keyboard shortcuts and photo gestures are disabled. Videos are muted.
The viewer opens directly; `autoplay: true` starts the slideshow, and
`view: "all"` includes subfolders. Failed files skip after 3 seconds during play.
Empty-library messages and config warnings remain visible. Browser autoplay
restrictions still apply. Use `?profile=embed&controls=0&autoplay=1` to override
via URL, or `controls=1` to restore controls. See [CONFIGURATION.md](CONFIGURATION.md).

Basic iframe:

    <div class="folderframe-embed">
      <iframe
        src="https://YOUR-FOLDERFRAME-SERVER/?profile=embed"
        title="Photo and video gallery"
        loading="lazy"
        allowfullscreen>
      </iframe>
    </div>

    <style>
    .folderframe-embed {
      width: 100%;
      aspect-ratio: 16 / 9;
      min-height: 420px;
    }
    .folderframe-embed iframe {
      width: 100%;
      height: 100%;
      border: 0;
      border-radius: 12px;
    }
    </style>

The iframe URL accepts the same source, album, view, sort, interval, shuffle,
autoplay, autorefresh, tv, imageMode, blurredBackground, density, controls,
showFilenames, download, copy, buttonLabels, and remember options. Use
profile=embed to apply embed defaults from folderframe.config.json; otherwise
the index defaults apply, even inside an iframe. Keyboard shortcuts work after
the visitor clicks or focuses the embedded gallery.

The web server hosting FolderFrame must permit framing. Remove or adjust an
X-Frame-Options header that blocks the host page, and ensure any Content-
Security-Policy frame-ancestors directive allows the site doing the embedding.
Fullscreen and autoplay remain subject to browser policies.

## Troubleshooting

### No media files detected

1.  Verify photos/ exists beside index.html.
2.  Open /photos/ directly in the browser.
3.  Confirm that a directory listing appears.
4.  Confirm the files use supported extensions.
5.  Verify directory listing or directory browsing is enabled for
    /photos/ and its subfolders.
6.  If using Python, make sure python3 -m http.server 8000 was started
    from the FolderFrame project directory, not from inside photos/.

### Changes do not appear

-   Click Refresh.
-   Verify Auto Refresh is enabled.
-   Hard-refresh the browser if JavaScript/HTML/CSS files themselves
    were changed.
-   Confirm you edited the copy of the site that the active web server
    is serving.

### HEIC image fails

The viewer shows recovery guidance for image and video failures. Retry reloads
the file, Next file moves on, Gallery returns to the grid, and Open original
opens the source in a separate tab. When the original returns HTTP 404 or 410,
FolderFrame removes it for the current page session. A running slideshow advances
immediately, while paused or manual viewing returns to the gallery. Other
playback failures keep the usual three-second skip or retry delay while the
slideshow is running. If a removed file is restored at the same URL, use Refresh
to check it again when it appears in the listing. Originals are never modified.

-   Open browser Developer Tools and check the Console.

-   Check the Network tab and verify the image request returns HTTP 200.

-   On Linux, inspect the real file type with:

    file photos/filename.heic

-   A .heic filename is not proof that the file actually contains HEIC
    data.

### Video fails

A recognized filename can still contain a codec the browser cannot
decode. On Docker, use **Try compatible playback** from **Viewer options**
if the video plays audio without a picture. On a static host, try the original
in a local player or export an H.264/AAC MP4 copy.

### Another device cannot connect to the Python server

-   Use the server’s LAN IP instead of localhost.
-   Confirm TCP port 8000 is allowed by the host firewall.
-   Confirm both devices can reach each other on the network.

## Security notes

The gallery does not provide authentication by itself.

If the server is exposed outside your trusted LAN:

- Add authentication at the web-server/reverse-proxy layer.
- Use HTTPS.
- Do not expose private photos or their directory listings to the public Internet.

For a local-only family gallery, keeping the service accessible only
from the trusted LAN is the simplest arrangement.

[Brand assets and usage](docs/branding/README.md)

## Support FolderFrame

If FolderFrame is useful to you, you can support its continued development:

    https://paypal.me/machogrog

## License

FolderFrame application code is available under the MIT License. See LICENSE.
The separate heic-to/libheif/libde265 decoder has LGPL terms; the complete
distribution is not solely MIT. See [third-party notices](THIRD_PARTY_NOTICES.md).
### Docker/Unraid Refresh

Current Docker deployments may advertise an optional same-origin Refresh endpoint. On those manifest sources, **Refresh** requests the existing incremental thumbnail, metadata, duration, and manifest worker, keeps the current library usable, and automatically loads the correlated result when it succeeds. If a viewer is active, applying the new listing waits until Gallery. Scheduled completions remain explicit; static and older deployments keep the ordinary browser-side refresh. Capability is explicit and is never inferred from worker status.
