## Tweet Lottery (RT & Quotes Picker)

A Chrome extension that collects participants from retweets and quote tweets of a specific post on X (Twitter), then picks random winners from unique users. The tweet author is excluded by default, and you can optionally filter to “followers only”.

### Key Features
- **Retweet/Quote collection**: Automatically scrolls and collects usernames from retweets and quote tweets.
- **Author auto-exclude**: The tweet author is removed from the pool.
- **Followers-only filter (optional)**: Uses the “Follows you” badge. When uncertain, it may open the profile page to double-check.
- **Live progress**: Shows real-time counts during collection.
- **Export results**: Copy winners to clipboard or download as CSV.
- **Safety guard**: UI appears only on your own tweet detail pages.

### Project Structure
```text
tweet-lottery/
├── package.json
├── tweetlottery/
│   ├── manifest.json
│   ├── icons/
│   │   └── TweetLottery.png
│   └── src/
│       ├── background.js
│       ├── content.js
│       └── options.html
└── tweetlottery.crx
```

### Installation (Recommended: Load Unpacked)
1. Open `chrome://extensions` and enable Developer mode.
2. Click “Load unpacked” and select the `tweetlottery` folder.
3. Grant requested permissions.

Note: You may also try dragging the provided `tweetlottery.crx` into the page, but Chrome may block it due to security policies. Loading the folder is the most reliable approach.

### Usage
1. While logged in to X, open the detail page of your own tweet. The path must be `/username/status/<tweetId>`.
2. A small floating panel appears at the bottom-right.
   - Set the number of winners.
   - Toggle “followers only” if needed.
   - Click “Collect RT + Quotes, then pick”.
3. During collection, progress counts for retweets/quotes are updated.
4. When done, winners are shown.
   - “Copy” places `@username\tdisplayName` text into clipboard.
   - “CSV” downloads `tweet-lottery-<tweetId>.csv`.

You can manage default options from the extension’s Options page: extension icon → right-click → Options, or `chrome://extensions` → Tweet Lottery → Details → Extension options.

### Permissions & How It Works
- **host_permissions (`x.com`, `twitter.com`)**: Runs only on these domains.
- **scripting**: Injects collection logic in target tabs to read the DOM.
- **tabs / windows**: Opens retweets/quotes pages in a small popup to scroll/collect.
- **storage**: Saves settings using `chrome.storage.sync`.
- **debugger**: Used to mitigate background throttling and emulate focus/idle state for more reliable collection.

The background service worker opens retweets and quotes pages in a small popup, auto-scrolls, and parses usernames. The content script renders the UI on the tweet detail page to display progress and results.

### Limitations & Notes
- **UI drift risk**: If X changes its DOM/accessibility structure, selector-based parsing may break.
- **Language environment**: We match strings like “Follows you/나를 팔로우 중/나를 팔로우합니다”. Accuracy may vary in other languages.
- **Privacy/Security**: Collection runs locally in your browser; no data is sent outside. Settings are stored in `chrome.storage.sync`.
- **Popup window**: A small popup (retweets/quotes page) briefly opens during collection.
- **Overlay conflicts**: In rare layouts or with other extensions, the panel might be obscured. Refresh the page or disable conflicting extensions.

### Troubleshooting
- **Panel doesn’t show**
  - Ensure you’re on the detail page of a tweet you authored.
  - Verify you are logged in to X.
  - Check the extension is loaded (`chrome://extensions`) and permissions are granted.
  - Refresh the page, or try again with a different language setting.
- **Collection seems stalled**
  - It may be due to network delays or virtualized lists. Wait a bit.
  - Toggle the extension off/on and retry.
- **Followers-only feels too narrow or slow**
  - When the badge is absent, it may open profiles to verify, which can take time.

### Development
- No build step is required; the source runs as-is. After editing files, click “Reload” on `chrome://extensions`.
- For packaging, use “Pack extension” in `chrome://extensions`.

### License
ISC License

### Status Note
- The Options page exposes `owner` and `allowed tweet IDs`, but in the current version the panel appears strictly on “your own tweet detail pages.” Stricter gating based on those option values may be expanded in a future version.


