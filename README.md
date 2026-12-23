# WatchWise

**Organise your YouTube Watch Later, your way.**

WatchWise is a Chrome extension that turns your Watch Later playlist into a searchable, filterable library. It loads the whole playlist in the background, groups videos into topics it discovers on its own, and lets you filter or search them instantly.

<!-- Add a screenshot here, for example:
![WatchWise on the Watch Later page](docs/screenshot.png)
-->

## Features

- **Loads the entire playlist** in the background, with no scrolling
- **Automatic topics** found from your own videos' titles and channels, shown as filter chips with counts
- **Instant filtering and search**, including titles in other languages
- **Grid and List views**, plus Rescan
- **Per-video menu (⋮):** copy a link or remove a video from Watch Later
- **On/off switch** in the WatchWise header to get YouTube's normal list back
- **Follows YouTube's light and dark theme**

## Install

WatchWise is not on the Chrome Web Store yet, so load it manually:

1. Download or clone this repository.
2. Open `chrome://extensions` (Chrome 111 or newer) and turn on **Developer mode**.
3. Click **Load unpacked** and select the **`public`** folder, not the repository root.
4. Open your Watch Later playlist: <https://www.youtube.com/playlist?list=WL>

After changing a file, reload the extension and hard-refresh YouTube (Ctrl+Shift+R, or Cmd+Shift+R on Mac).

## How it works

WatchWise asks YouTube's internal API for your playlist page by page, using the session you are already signed in with. It clusters the videos by the words and channels they share, merges similar clusters into a few broad topics, and names each after a phrase its videos have in common. Filtering and search then run on the data in memory. It is plain JavaScript and CSS, with no build step and no dependencies.

## Privacy

Everything runs locally in your browser. WatchWise only talks to youtube.com, has no server of its own and collects no analytics. The only thing it saves is your on/off choice. If something goes wrong, a **Copy diagnostic info** button copies a short report with no video titles and no cookie values.

## Limitations

- **Unofficial.** Not affiliated with or endorsed by YouTube or Google.
- **Uses YouTube's undocumented internal API,** because the official API cannot read Watch Later. YouTube can change its pages and break WatchWise.
- **Topics are word-based,** so some chips are vague and a topic can be split across chips. Use search for anything they miss.
- **Removing videos is lightly tested.** Try it on a video you don't mind losing first.
- **Limited testing:** a few accounts, in Chrome only. Unavailable (deleted or private) videos are hidden by YouTube, so counts can be lower than YouTube's.

## Troubleshooting

- **"Manifest file is missing":** select the `public` folder.
- **0 videos or an error:** make sure you're signed in, reload the extension, hard-refresh, and if it still fails click **Copy diagnostic info** and open an issue.
