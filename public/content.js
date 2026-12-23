(() => {
  "use strict";

  if (window.__WATCHWISE_V9__) return;
  window.__WATCHWISE_V9__ = true;

  // Printed on load so you can confirm Chrome is running this exact file.
  const BUILD = "1.1.1";
  const DEBUG = false; // true prints extra console logs and enables WatchWiseDebug.report().
  const log = (...args) => { if (DEBUG) console.log(...args); };
  log("WatchWise build:", BUILD);

  // SETTINGS
  const SAMPLE_SIZE = 200;
  const MAX_PAGES = 500;
  const PAGE_DELAY = 300;
  const RENDER_EVERY = 2;

  let videos = new Map();
  let categories = [];
  let vocabulary = new Map();
  let continuation = null;
  let clickTrackingParams = null;
  let selectedCategory = "All";
  let query = "";
  let nativePlaylist = null;
  let fullLoaded = false;
  let loading = false;
  let loadError = null;
  let reportedCount = null; // Video count YouTube shows for the playlist.
  let stats = { skipped: 0, duplicates: 0 };
  // The on/off choice is remembered between visits.
  let enabled = (() => {
    try {
      return localStorage.getItem("watchwise:enabled") !== "0";
    } catch {
      return true;
    }
  })();

  let openMenu = null; // The card menu that is currently open.
  let authVariant = 0; // 0: classic sign-in hash, 1: includes the user session id
  let diag = {};
  let runId = 0; // Changes on every reset so older async runs stop.

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  const STOP_WORDS = new Set(`
    the and for with from into about your this that what when
    where why how are was were you all can will just have has
    its our their they them then than but not now new best
    full complete official tutorial course guide video videos
    watch part episode beginner beginners advanced explained
    learn learning introduction shorts short make made using
    everything something really very more most only also
    my me i we he she it a an to of in on at by as is be
    do did does if or so up out over after before
    please like subscribe channel playlist youtube
    day days week weeks hour hours
  `.trim().split(/\s+/));

  function isWatchLater() {
    return new URLSearchParams(location.search).get("list") === "WL";
  }

  // --------------------------------
  // SAFE OBJECT SEARCH
  // --------------------------------

  function findAll(object, key, output = [], seen = new WeakSet()) {
    if (!object || typeof object !== "object" || seen.has(object)) {
      return output;
    }

    seen.add(object);

    if (Object.prototype.hasOwnProperty.call(object, key)) {
      output.push(object[key]);
    }

    for (const value of Object.values(object)) {
      if (value && typeof value === "object") {
        findAll(value, key, output, seen);
      }
    }

    return output;
  }

  function getText(value) {
    if (!value) return "";
    if (typeof value === "string") return value;
    if (value.simpleText) return value.simpleText;
    if (typeof value.content === "string") return value.content;

    if (value.runs) {
      return value.runs.map(x => x.text || "").join("");
    }

    return "";
  }

  // --------------------------------
  // VIDEO EXTRACTION
  // --------------------------------

  function addVideoData(id, title, thumbnail, duration, channel = "", setVideoId = "") {
    if (!id || !title) {
      stats.skipped++;
      return;
    }

    if (videos.has(id)) {
      stats.duplicates++;
      return;
    }

    videos.set(id, {
      id,
      title,
      thumbnail: thumbnail ||
        `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
      duration: duration || "",
      channel: (channel || "").trim(),
      setVideoId: setVideoId || "",
      url: `https://www.youtube.com/watch?v=${id}`,
      category: "Other"
    });
  }

  function addOldVideo(renderer) {
    if (!renderer) return;

    const id = renderer.videoId;
    const title = getText(renderer.title).trim();

    if (!id || !title) {
      stats.skipped++;
      return;
    }

    const thumbs = renderer.thumbnail?.thumbnails || [];

    const thumbnail = thumbs.length
      ? thumbs[thumbs.length - 1].url
      : "";

    const duration =
      getText(renderer.lengthText) ||
      getText(
        renderer.thumbnailOverlays?.find(
          x => x.thumbnailOverlayTimeStatusRenderer
        )?.thumbnailOverlayTimeStatusRenderer?.text
      );

    const channel =
      getText(renderer.shortBylineText) ||
      getText(renderer.longBylineText);

    addVideoData(id, title, thumbnail, duration, channel, renderer.setVideoId);
  }

  function lockupChannel(lockup) {
    const rows =
      lockup.metadata?.lockupMetadataViewModel?.metadata
        ?.contentMetadataViewModel?.metadataRows;

    if (Array.isArray(rows)) {
      for (const row of rows) {
        const text = getText(row?.metadataParts?.[0]?.text);
        if (text) return text;
      }
    }

    return "";
  }

  function addLockupVideo(lockup) {
    if (!lockup) return;

    const id =
      lockup.contentId ||
      lockup.videoId ||
      lockup.content_id;

    const metadata = lockup.metadata?.lockupMetadataViewModel;

    const title =
      getText(metadata?.title) ||
      getText(lockup.title) ||
      getText(lockup.accessibilityText);

    if (!id || !title) return;

    const thumbnailSources = findAll(
      lockup.contentImage || {},
      "url"
    );

    const thumbnail =
      thumbnailSources
        .filter(url =>
          typeof url === "string" &&
          url.startsWith("http")
        )
        .at(-1) || "";

    const badges = findAll(
      lockup.contentImage || {},
      "thumbnailBadgeViewModel"
    );

    let duration = "";

    for (const badge of badges) {
      const text = getText(badge.text);

      if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(text)) {
        duration = text;
        break;
      }
    }

    if (!duration) {
      const overlays = findAll(
        lockup,
        "thumbnailOverlayTimeStatusRenderer"
      );

      for (const overlay of overlays) {
        const text = getText(overlay?.text);
        if (text) {
          duration = text;
          break;
        }
      }
    }

    addVideoData(id, title, thumbnail, duration, lockupChannel(lockup));
  }

  function extractVideoFromItem(item) {
    if (!item || typeof item !== "object") return;

    if (item.playlistVideoRenderer) {
      addOldVideo(item.playlistVideoRenderer);
    }

    if (item.lockupViewModel) {
      addLockupVideo(item.lockupViewModel);
    }

    if (item.richItemRenderer?.content) {
      extractVideoFromItem(item.richItemRenderer.content);
    }

    if (item.itemSectionRenderer?.contents) {
      extractVideosFromItems(item.itemSectionRenderer.contents);
    }
  }

  function extractVideosFromItems(items) {
    if (!Array.isArray(items)) return 0;

    const before = videos.size;

    for (const item of items) {
      extractVideoFromItem(item);
    }

    return videos.size - before;
  }

  // --------------------------------
  // CONTINUATION TOKEN EXTRACTION
  // --------------------------------

  function tokenFromContinuationItem(item) {
    if (!item || typeof item !== "object") return null;

    // Older YouTube continuation renderer.
    const oldRenderer = item.continuationItemRenderer;

    if (oldRenderer) {
      const endpoint = oldRenderer.continuationEndpoint;

      // Actual format found in your console:
      // endpoint.commandExecutorCommand.commands[].continuationCommand.token

      const commands =
        endpoint?.commandExecutorCommand?.commands || [];

      for (const commandItem of commands) {
        const command = commandItem?.continuationCommand;

        if (command?.token) {
          return {
            token: command.token,
            clickTrackingParams:
              endpoint?.clickTrackingParams || null
          };
        }
      }

      // Other older formats.
      const directToken =
        endpoint?.continuationCommand?.token ||
        endpoint?.command?.continuationCommand?.token;

      if (directToken) {
        return {
          token: directToken,
          clickTrackingParams:
            endpoint?.clickTrackingParams || null
        };
      }

      if (endpoint) {
        const nestedCommands = findAll(
          endpoint,
          "continuationCommand"
        );

        for (const command of nestedCommands) {
          if (command?.token) {
            return {
              token: command.token,
              clickTrackingParams:
                endpoint.clickTrackingParams || null
            };
          }
        }
      }
    }

    // Newer continuationItemViewModel format.
    const model = item.continuationItemViewModel;

    if (model) {
      const command = model.continuationCommand;

      const nested =
        command?.innertubeCommand?.continuationCommand;

      if (nested?.token) {
        return {
          token: nested.token,
          clickTrackingParams:
            command?.innertubeCommand?.clickTrackingParams ||
            command?.clickTrackingParams ||
            model.clickTrackingParams ||
            null
        };
      }

      if (command?.token) {
        return {
          token: command.token,
          clickTrackingParams:
            model.clickTrackingParams || null
        };
      }

      const nestedCommands = findAll(
        model,
        "continuationCommand"
      );

      for (const candidate of nestedCommands) {
        if (candidate?.token) {
          return {
            token: candidate.token,
            clickTrackingParams:
              model.clickTrackingParams || null
          };
        }
      }
    }

    return null;
  }

  function continuationFromItems(items) {
    if (!Array.isArray(items)) return null;

    for (let i = items.length - 1; i >= 0; i--) {
      const result = tokenFromContinuationItem(items[i]);
      if (result) return result;
    }

    return null;
  }

  function extractOldPlaylist(data) {
    const lists = findAll(data, "playlistVideoListRenderer");

    for (const playlist of lists) {
      if (!Array.isArray(playlist?.contents)) continue;

      const before = videos.size;
      extractVideosFromItems(playlist.contents);

      if (videos.size > before || playlist.contents.length) {
        const next = continuationFromItems(playlist.contents);

        if (next) return next;

        if (playlist.continuations?.length) {
          const oldToken =
            playlist.continuations[0]
              ?.nextContinuationData?.continuation;

          if (oldToken) {
            return {
              token: oldToken,
              clickTrackingParams: null
            };
          }
        }

        return null;
      }
    }

    return null;
  }

  function extractNewPlaylist(data) {
    const sectionLists = findAll(data, "sectionListRenderer");

    for (const sectionList of sectionLists) {
      const sections = sectionList?.contents;

      if (!Array.isArray(sections)) continue;

      for (const section of sections) {
        const itemSection = section?.itemSectionRenderer;

        if (!itemSection || !Array.isArray(itemSection.contents)) {
          continue;
        }

        const items = itemSection.contents;
        const before = videos.size;

        extractVideosFromItems(items);

        if (videos.size === before) continue;

        return continuationFromItems(items);
      }
    }

    return null;
  }

  function readReportedCount(data) {
    try {
      const json = JSON.stringify(data);
      const match =
        json.match(/"([\d,]+) videos?"/) ||
        json.match(/"text":"([\d,]+)"\},\{"text":" videos?"/);

      return match ? parseInt(match[1].replace(/,/g, ""), 10) : null;
    } catch {
      return null;
    }
  }

  // Describes the shape of a response without logging any video content.
  function describeData(data) {
    try {
      return {
        topLevelKeys: Object.keys(data || {}).slice(0, 12),
        playlistLists: findAll(data, "playlistVideoListRenderer").map(list => ({
          items: list?.contents?.length,
          firstItemKeys: Object.keys(list?.contents?.[0] || {})
        })),
        sectionLists: findAll(data, "sectionListRenderer").length,
        youtubeMessage: getYouTubeError(data)
      };
    } catch (error) {
      return String(error);
    }
  }

  function readInitialPlaylist(data) {
    reportedCount = readReportedCount(data) ?? reportedCount;

    let next = extractOldPlaylist(data);

    if (!next) {
      next = extractNewPlaylist(data);
    }

    if (next) {
      continuation = next.token;
      clickTrackingParams = next.clickTrackingParams;
    }

    if (videos.size === 0) {
      console.warn("WatchWise diagnostic (no videos found):", describeData(data));
    }

    log("WatchWise initial videos:", videos.size);
    log("WatchWise playlist size reported by YouTube:", reportedCount);
    log(
      "WatchWise playlist continuation:",
      Boolean(continuation)
    );

    return videos.size > 0;
  }

  // --------------------------------
  // AUTHENTICATION
  // --------------------------------

  function getCookie(name) {
    const prefix = `${name}=`;
    const entry = document.cookie
      .split(";")
      .map(part => part.trim())
      .find(part => part.startsWith(prefix));

    if (!entry) return null;

    return decodeURIComponent(entry.slice(prefix.length));
  }

  async function sha1Hex(value) {
    const data = new TextEncoder().encode(value);
    const digest = await crypto.subtle.digest("SHA-1", data);

    return [...new Uint8Array(digest)]
      .map(byte => byte.toString(16).padStart(2, "0"))
      .join("");
  }

  async function getYouTubeAuthHeaders(config, withUser = false) {
    const origin = location.origin;
    const timestamp = Math.floor(Date.now() / 1000);

    const cookieTypes = [
      ["SAPISID", "SAPISIDHASH"],
      ["__Secure-1PAPISID", "SAPISID1PHASH"],
      ["__Secure-3PAPISID", "SAPISID3PHASH"]
    ];

    const authorizationParts = [];

    for (const [cookieName, scheme] of cookieTypes) {
      const cookieValue = getCookie(cookieName);

      if (!cookieValue) continue;

      const user = withUser && config.userSessionId;

      const hash = await sha1Hex(
        user
          ? `${config.userSessionId} ${timestamp} ${cookieValue} ${origin}`
          : `${timestamp} ${cookieValue} ${origin}`
      );

      authorizationParts.push(
        `${scheme} ${timestamp}_${hash}${user ? "_u" : ""}`
      );
    }

    if (!authorizationParts.length) {
      throw new Error(
        "YouTube authentication cookie was not accessible. " +
        "Refresh YouTube and check that you are signed in."
      );
    }

    const headers = {
      "Authorization": authorizationParts.join(" "),
      "X-Goog-AuthUser": String(config.sessionIndex ?? 0),
      "X-Origin": origin,
      "X-Youtube-Bootstrap-Logged-In": "true"
    };

    if (config.delegatedSessionId) {
      headers["X-Goog-PageId"] = config.delegatedSessionId;
    }

    return headers;
  }

  // --------------------------------
  // CONTINUATION RESPONSE EXTRACTION
  // --------------------------------

  function getContinuationItems(data) {
    const appendActions = findAll(
      data,
      "appendContinuationItemsAction"
    );

    for (let i = appendActions.length - 1; i >= 0; i--) {
      const items = appendActions[i]?.continuationItems;
      if (Array.isArray(items)) return items;
    }

    const reloadCommands = findAll(
      data,
      "reloadContinuationItemsCommand"
    );

    for (let i = reloadCommands.length - 1; i >= 0; i--) {
      const items = reloadCommands[i]?.continuationItems;
      if (Array.isArray(items)) return items;
    }

    const oldLists = findAll(
      data,
      "playlistVideoListContinuation"
    );

    for (const list of oldLists) {
      if (Array.isArray(list?.contents)) {
        return list.contents;
      }
    }

    const sectionContinuations = findAll(
      data,
      "itemSectionContinuation"
    );

    for (const section of sectionContinuations) {
      if (Array.isArray(section?.contents)) {
        return section.contents;
      }
    }

    return null;
  }

  function getYouTubeError(data) {
    const alerts = findAll(data, "alertRenderer");

    for (const alert of alerts) {
      const message = getText(alert?.text);
      if (message) return message;
    }

    return null;
  }

  // --------------------------------
  // YOUTUBE CONFIGURATION
  // --------------------------------

  function getYouTubeConfig() {
    const config = window.ytcfg;

    if (!config?.get) {
      throw new Error("YouTube configuration is unavailable.");
    }

    const apiKey = config.get("INNERTUBE_API_KEY");
    const context = config.get("INNERTUBE_CONTEXT");

    if (!apiKey || !context) {
      throw new Error("YouTube API configuration is incomplete.");
    }

    return {
      apiKey,
      context,
      clientName: config.get("INNERTUBE_CONTEXT_CLIENT_NAME") || 1,
      clientVersion: config.get("INNERTUBE_CLIENT_VERSION") || "",
      visitorData: config.get("VISITOR_DATA"),
      sessionIndex: config.get("SESSION_INDEX"),
      delegatedSessionId: config.get("DELEGATED_SESSION_ID"),
      userSessionId: (() => {
        const direct = config.get("USER_SESSION_ID");
        if (direct) return String(direct);

        // DATASYNC_ID looks like "delegated||user" or "user||".
        const sync = config.get("DATASYNC_ID");
        if (typeof sync === "string") {
          const parts = sync.split("||");
          return parts[1] || parts[0] || null;
        }

        return null;
      })()
    };
  }

  // YouTube reports whether it treated a request as signed in.
  function getLoggedInFlag(data) {
    for (const service of data?.responseContext?.serviceTrackingParams || []) {
      const param = service.params?.find(x => x.key === "logged_in");
      if (param) return param.value === "1" ? "yes" : "no";
    }
    return "unknown";
  }

  // --------------------------------
  // BACKGROUND PAGE REQUEST
  // --------------------------------

  // First page straight from YouTube's API. Page data (ytInitialData) is only
  // filled on a fresh page load, so it can be missing or stale after you
  // navigate to Watch Later from another YouTube page, or after Rescan.
  const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));

  // One authenticated request to YouTube's browse API. Retries temporary
  // failures, and if YouTube treats the request as signed out it retries once
  // with the user-session variant of the sign-in hash.
  async function postBrowse(extra, path = "browse") {
    const config = getYouTubeConfig();

    const endpoint =
      `/youtubei/v1/${path}?prettyPrint=false&key=${encodeURIComponent(config.apiKey)}`;

    const send = async variant => {
      const authHeaders = await getYouTubeAuthHeaders(config, variant === 1);

      const headers = {
        "Content-Type": "application/json",
        "X-YouTube-Client-Name": String(config.clientName),
        "X-YouTube-Client-Version": config.clientVersion,
        ...authHeaders
      };

      if (config.visitorData) {
        headers["X-Goog-Visitor-Id"] = config.visitorData;
      }

      let lastError = null;

      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const response = await fetch(endpoint, {
            method: "POST",
            credentials: "include",
            cache: "no-store",
            headers,
            body: JSON.stringify({ context: config.context, ...extra }),
            referrer: location.href
          });

          if (response.status === 429 || response.status >= 500) {
            lastError = new Error(`YouTube API returned HTTP ${response.status}`);
            if (attempt < 2) await sleepMs(500 * (attempt + 1));
            continue;
          }

          if (!response.ok) {
            const text = await response.text().catch(() => "");
            const error = new Error(
              `YouTube API returned HTTP ${response.status}: ${text.slice(0, 200)}`
            );
            error.fatal = true;
            throw error;
          }

          return { data: await response.json(), status: response.status };
        } catch (error) {
          if (error.fatal) throw error;
          lastError = error;
          if (attempt < 2) await sleepMs(500 * (attempt + 1));
        }
      }

      throw lastError || new Error("YouTube request failed.");
    };

    const signedOut = result =>
      getLoggedInFlag(result.data) === "no" ||
      Boolean(getYouTubeError(result.data));

    let result = await send(authVariant);

    if (authVariant === 0 && config.userSessionId && signedOut(result)) {
      try {
        const second = await send(1);

        if (!signedOut(second)) {
          authVariant = 1;
          result = second;
          log("WatchWise: using the user-session sign-in variant");
        }
      } catch (error) {
        log("WatchWise: sign-in variant retry failed:", error.message);
      }
    }

    diag.authVariant = authVariant;
    diag.hasUserSessionId = Boolean(config.userSessionId);
    diag.lastSignedIn = getLoggedInFlag(result.data);

    return result;
  }

  // First page from YouTube's API. Page data (ytInitialData) is only filled
  // on a fresh page load, so it can be missing or stale after navigation.
  async function fetchFirstPage() {
    const { data, status } = await postBrowse({ browseId: "VLWL" });

    log(
      "WatchWise first page: HTTP", status,
      "| signed in:", getLoggedInFlag(data)
    );

    return data;
  }

  // Fresh page HTML, authenticated by your cookies alone.
  async function fetchPageHtmlData() {
    const response = await fetch("/playlist?list=WL", {
      credentials: "include",
      cache: "no-store"
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const html = await response.text();
    const match = html.match(/ytInitialData\s*=\s*(\{[\s\S]*?\});\s*<\/script>/);

    if (!match) throw new Error("page data was not found in the page HTML");

    return JSON.parse(match[1]);
  }

  async function fetchNextPage() {
    if (!continuation) return false;

    const run = runId;
    const oldToken = continuation;
    const oldCount = videos.size;

    const body = { continuation: oldToken };

    if (clickTrackingParams) {
      body.clickTracking = { clickTrackingParams };
    }

    const { data, status } = await postBrowse(body);

    // A reset happened while waiting: discard this stale page.
    if (run !== runId) return false;

    const loggedIn = getLoggedInFlag(data);
    log(
      "WatchWise response: HTTP", status,
      "| YouTube saw you as signed in:", loggedIn
    );

    // Surface YouTube's own error message instead of a generic parser error.
    const youtubeError = getYouTubeError(data);

    if (youtubeError) {
      console.error("WatchWise YouTube API error:", youtubeError, data);

      throw new Error(
        `YouTube rejected the continuation request: ${youtubeError} ` +
        `(signed in: ${loggedIn})`
      );
    }

    const items = getContinuationItems(data);

    if (!items) {
      console.error(
        "WatchWise unexpected continuation response:",
        data
      );

      throw new Error(
        "YouTube returned an unfamiliar continuation response. " +
        "Open the console for details."
      );
    }

    const knownBefore = stats.duplicates + stats.skipped;
    const count = extractVideosFromItems(items);
    const next = continuationFromItems(items);

    // A page of only duplicates or hidden videos is fine; an unrecognised
    // layout is not.
    if (
      count === 0 &&
      stats.duplicates + stats.skipped === knownBefore &&
      items.some(item => !item?.continuationItemRenderer)
    ) {
      console.error(
        "WatchWise received continuation items but found no playlist videos:",
        describeData({ items })
      );

      throw new Error(
        "YouTube returned a page without recognizable playlist videos."
      );
    }

    if (!next) {
      continuation = null;
      clickTrackingParams = null;
    } else if (next.token === oldToken) {
      throw new Error(
        "YouTube repeated a continuation token. Stopping to prevent an infinite loop."
      );
    } else {
      continuation = next.token;
      clickTrackingParams = next.clickTrackingParams;
    }

    log(
      "WatchWise page:",
      count,
      "new videos;",
      videos.size,
      "unique videos collected;",
      "next page:",
      Boolean(continuation)
    );

    return videos.size > oldCount;
  }

  // --------------------------------
  // DYNAMIC CATEGORY DISCOVERY
  // ORIGINAL ALGORITHM PRESERVED
  // --------------------------------

  const segmenter =
    typeof Intl !== "undefined" && Intl.Segmenter
      ? new Intl.Segmenter(undefined, { granularity: "word" })
      : null;

  const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

  // All words of a title, lowercase, without numbers. Uses the browser's
  // word segmenter so languages written without spaces work too.
  function titleWords(title) {
    const text = title.toLowerCase().replace(/https?:\/\/\S+/g, " ");
    const out = [];

    if (segmenter) {
      for (const part of segmenter.segment(text)) {
        if (part.isWordLike && !/^\d+$/.test(part.segment)) {
          out.push(part.segment);
        }
      }
    } else {
      text
        .replace(/[^\p{L}\p{N}+# ]/gu, " ")
        .split(/\s+/)
        .forEach(word => {
          if (word && !/^\d+$/.test(word)) out.push(word);
        });
    }

    return out;
  }

  function tokenize(title) {
    const words = titleWords(title).filter(word =>
      word.length > (CJK.test(word) ? 1 : 2) &&
      !STOP_WORDS.has(word)
    );

    const result = [...words];

    for (let i = 0; i < words.length - 1; i++) {
      result.push(`${words[i]}_${words[i + 1]}`);
    }

    return result;
  }

  // Title words plus the channel name (videos from one channel tend to share a topic).
  function featureTokens(video) {
    const tokens = tokenize(video.title);

    if (video.channel) {
      const token = `ch:${video.channel.toLowerCase()}`;
      tokens.push(token, token);
    }

    return tokens;
  }

  // Phrases of 1-3 words in a title, used to name topics.
  function titlePhrases(title) {
    const words = titleWords(title);
    const phrases = new Set();

    for (let n = 1; n <= 3; n++) {
      for (let i = 0; i + n <= words.length; i++) {
        phrases.add(words.slice(i, i + n).join(" "));
      }
    }

    return phrases;
  }

  function normalize(vector) {
    let magnitude = 0;

    for (const value of vector.values()) {
      magnitude += value * value;
    }

    magnitude = Math.sqrt(magnitude);

    if (magnitude) {
      for (const [key, value] of vector) {
        vector.set(key, value / magnitude);
      }
    }

    return vector;
  }

  function similarity(a, b) {
    let score = 0;

    a.forEach((value, key) => {
      score += value * (b.get(key) || 0);
    });

    return score;
  }

  function vectorize(video) {
    const counts = new Map();

    featureTokens(video).forEach(word => {
      if (vocabulary.has(word)) {
        counts.set(word, (counts.get(word) || 0) + 1);
      }
    });

    const vector = new Map();

    counts.forEach((count, word) => {
      vector.set(
        word,
        (1 + Math.log(count)) * vocabulary.get(word)
      );
    });

    return normalize(vector);
  }

  function centroid(documents) {
    const result = new Map();

    documents.forEach(doc => {
      doc.vector.forEach((value, word) => {
        result.set(word, (result.get(word) || 0) + value);
      });
    });

    result.forEach((value, word) => {
      result.set(word, value / documents.length);
    });

    return normalize(result);
  }

  function discoverTopics(sample) {
    const frequency = new Map();

    sample.forEach(video => {
      new Set(featureTokens(video)).forEach(word => {
        frequency.set(word, (frequency.get(word) || 0) + 1);
      });
    });

    vocabulary = new Map(
      [...frequency.entries()]
        .filter(([word, count]) =>
          count >= 3 &&
          count <= sample.length * 0.65
        )
        .map(([word, count]) => [
          word,
          Math.log(1 + sample.length / (1 + count))
        ])
    );

    const phraseFrequency = new Map();

    const documents = sample.map(video => ({
      video,
      vector: vectorize(video),
      phrases: titlePhrases(video.title)
    })).filter(doc => doc.vector.size);

    documents.forEach(doc => {
      doc.phrases.forEach(phrase => {
        phraseFrequency.set(phrase, (phraseFrequency.get(phrase) || 0) + 1);
      });
    });

    if (documents.length < 15) {
      throw new Error("Not enough video titles to discover topics.");
    }

    const k = Math.min(
      14,
      Math.max(6, Math.round(Math.sqrt(documents.length / 3))),
      Math.floor(documents.length / 4)
    );

    const centers = [documents[0].vector];

    while (centers.length < k) {
      let best = null;
      let distance = -1;

      documents.forEach(doc => {
        const closest = Math.max(
          ...centers.map(center => similarity(doc.vector, center))
        );

        if (1 - closest > distance) {
          distance = 1 - closest;
          best = doc.vector;
        }
      });

      if (!best) break;
      centers.push(best);
    }

    const assignments = new Array(documents.length).fill(-1);

    for (let iteration = 0; iteration < 25; iteration++) {
      let changed = false;

      documents.forEach((doc, index) => {
        let best = 0;
        let score = -1;

        centers.forEach((center, cluster) => {
          const current = similarity(doc.vector, center);

          if (current > score) {
            score = current;
            best = cluster;
          }
        });

        if (assignments[index] !== best) {
          assignments[index] = best;
          changed = true;
        }
      });

      centers.forEach((_, cluster) => {
        const members = documents.filter(
          (_, index) => assignments[index] === cluster
        );

        if (members.length) {
          centers[cluster] = centroid(members);
        }
      });

      if (!changed) break;
    }

    // Group documents by cluster.
    let groups = centers
      .map((center, cluster) => ({
        center,
        members: documents.filter((_, index) => assignments[index] === cluster)
      }))
      .filter(group => group.members.length);

    const mergeGroups = (a, b) => {
      const members = [...groups[a].members, ...groups[b].members];
      groups[a] = { members, center: centroid(members) };
      groups.splice(b, 1);
    };

    const minSize = Math.max(4, Math.ceil(documents.length * 0.01));

    // 1) Merge clusters that are really the same topic.
    while (groups.length > 1) {
      let bestA = -1;
      let bestB = -1;
      let bestSimilarity = 0;

      for (let a = 0; a < groups.length; a++) {
        for (let b = a + 1; b < groups.length; b++) {
          const score = similarity(groups[a].center, groups[b].center);

          if (score > bestSimilarity) {
            bestSimilarity = score;
            bestA = a;
            bestB = b;
          }
        }
      }

      if (bestSimilarity < MERGE_SIMILARITY) break;
      mergeGroups(bestA, bestB);
    }

    // 2) Keep a few broad topics: absorb the smallest group into its closest
    //    match until at most MAX_CATEGORIES remain and none is a fragment.
    while (groups.length > 1) {
      let smallest = 0;

      groups.forEach((group, index) => {
        if (group.members.length < groups[smallest].members.length) {
          smallest = index;
        }
      });

      const tooMany = groups.length > MAX_CATEGORIES;
      const fragment = groups[smallest].members.length < minSize;

      if (!tooMany && !fragment) break;

      let partner = -1;
      let partnerSimilarity = -1;

      groups.forEach((group, index) => {
        if (index === smallest) return;
        const score = similarity(groups[smallest].center, group.center);

        if (score > partnerSimilarity) {
          partnerSimilarity = score;
          partner = index;
        }
      });

      mergeGroups(Math.min(smallest, partner), Math.max(smallest, partner));
    }

    const nameOf = group =>
      nameTopic(group.members, phraseFrequency, documents.length) ||
      keywordName(group.members);

    let named = groups
      .filter(group => group.members.length >= minSize)
      .map(group => ({ group, name: nameOf(group) }));

    // Topics that ended up with the same name are the same topic: merge them.
    for (let i = 0; i < named.length; i++) {
      for (let j = named.length - 1; j > i; j--) {
        if (named[i].name === named[j].name) {
          const members = [...named[i].group.members, ...named[j].group.members];
          named[i].group = { members, center: centroid(members) };
          named[i].name = nameOf(named[i].group);
          named.splice(j, 1);
          j = named.length;
        }
      }
    }

    categories = named.map(({ group, name }) => ({
      name,
      centroid: group.center
    }));

    // Last resort: keep any remaining duplicate names distinct.
    const usedNames = new Set();

    categories.forEach(category => {
      const base = category.name;
      let name = base;
      let number = 2;

      while (usedNames.has(name)) {
        name = `${base} ${number++}`;
      }

      category.name = name;
      usedNames.add(name);
    });
  }

  const MERGE_SIMILARITY = 0.5;
  const MAX_CATEGORIES = 7;

  const capitalize = text =>
    text
      .split(" ")
      .map(word => word.charAt(0).toUpperCase() + word.slice(1))
      .join(" ")
      .replace(
        /(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]) (?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu,
        ""
      );

  // Fallback name from the cluster's strongest keywords.
  function keywordName(members) {
    const scores = new Map();

    members.forEach(doc => {
      doc.vector.forEach((value, word) => {
        scores.set(word, (scores.get(word) || 0) + value);
      });
    });

    const keywords = [...scores.entries()]
      .filter(([word]) => !word.startsWith("ch:"))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 2)
      .map(([word]) => capitalize(word.replace(/_/g, " ")));

    return keywords.length ? keywords.join(" & ") : "Topic";
  }

  // Name a topic after the phrase its titles share and other titles lack,
  // for example "Study With Me". No predefined topic list is used.
  function nameTopic(members, phraseFrequency, total) {
    const counts = new Map();

    members.forEach(doc => {
      doc.phrases.forEach(phrase => {
        counts.set(phrase, (counts.get(phrase) || 0) + 1);
      });
    });

    const candidates = [];

    counts.forEach((count, phrase) => {
      const coverage = count / members.length;
      if (count < 3 || coverage < 0.05) return;

      const words = phrase.split(" ");

      if (
        words.length === 1 &&
        (STOP_WORDS.has(phrase) ||
          phrase.length < (CJK.test(phrase) ? 2 : 3))
      ) {
        return;
      }

      const lift = coverage / ((phraseFrequency.get(phrase) || count) / total);
      if (lift < 2) return;

      candidates.push({
        phrase,
        words,
        coverage,
        score: coverage * Math.log2(lift)
      });
    });

    if (!candidates.length) return null;

    candidates.sort((a, b) => b.score - a.score);

    // Prefer the longest phrase that contains the best one and is nearly as common.
    const extend = best => {
      let result = best;

      candidates.forEach(candidate => {
        if (
          candidate.words.length > result.words.length &&
          candidate.coverage >= best.coverage * 0.6 &&
          ` ${candidate.phrase} `.includes(` ${best.phrase} `)
        ) {
          result = candidate;
        }
      });

      return result;
    };

    const first = extend(candidates[0]);
    const parts = [first.phrase];

    const unrelated = candidates.filter(candidate =>
      !candidate.words.some(word => first.words.includes(word))
    );

    const second = unrelated.find(
      candidate => candidate.coverage >= Math.max(0.08, first.coverage * 0.5)
    );

    if (second) {
      let best = second;

      unrelated.forEach(candidate => {
        if (
          candidate.words.length > best.words.length &&
          candidate.coverage >= second.coverage * 0.6 &&
          ` ${candidate.phrase} `.includes(` ${second.phrase} `)
        ) {
          best = candidate;
        }
      });

      parts.push(best.phrase);
    }

    return parts.map(capitalize).join(" & ");
  }

  function classifyVideos() {
    videos.forEach(video => {
      const vector = vectorize(video);

      let best = null;
      let bestScore = -1;

      categories.forEach(category => {
        const score = similarity(vector, category.centroid);

        if (score > bestScore) {
          bestScore = score;
          best = category;
        }
      });

      video.category =
        best && bestScore >= 0.06
          ? best.name
          : "Other";
    });
  }

  // --------------------------------
  // INTERFACE
  // --------------------------------

  function findNativePlaylist() {
    return document.querySelector(
      "ytd-playlist-video-list-renderer"
    );
  }

  function createInterface() {
    const native = findNativePlaylist();
    if (!native) return null;

    const existing = document.getElementById("watchwise-root");
    if (existing) return existing;

    nativePlaylist = native;

    const root = document.createElement("section");
    root.id = "watchwise-root";
    root.dataset.view = "grid";

    const header = document.createElement("header");
    header.className = "ww-heading";

    const info = document.createElement("div");

    const eyebrow = document.createElement("div");
    eyebrow.className = "ww-eyebrow";
    eyebrow.textContent = "YOUR PERSONAL VIDEO ORGANIZER";

    const title = document.createElement("h2");
    title.textContent = "WatchWise";

    const status = document.createElement("p");
    status.className = "ww-status";
    status.textContent = "Connecting to Watch Later...";

    info.append(eyebrow, title, status);

    const controls = document.createElement("div");
    controls.className = "ww-controls";

    const toggle = document.createElement("div");
    toggle.className = "ww-view-toggle";

    ["grid", "list"].forEach(view => {
      const button = document.createElement("button");
      button.className = "ww-view-btn";
      button.dataset.view = view;
      button.textContent = view === "grid" ? "Grid" : "List";

      if (view === "grid") {
        button.classList.add("ww-selected");
      }

      button.addEventListener("click", () => {
        root.dataset.view = view;

        toggle.querySelectorAll(".ww-view-btn").forEach(item => {
          item.classList.toggle("ww-selected", item === button);
        });
      });

      toggle.appendChild(button);
    });

    const rescan = document.createElement("button");
    rescan.className = "ww-view-btn";
    rescan.textContent = "Rescan playlist";

    rescan.addEventListener("click", () => {
      if (loading) return;
      reset();
      initialize();
    });

    const power = document.createElement("button");
    power.className = "ww-view-btn ww-power";
    power.type = "button";
    power.addEventListener("click", () => setEnabled(!enabled));

    controls.append(power, rescan, toggle);
    header.append(info, controls);

    const search = document.createElement("div");
    search.className = "ww-search";

    const searchInput = document.createElement("input");
    searchInput.className = "ww-search-input";
    searchInput.type = "search";
    searchInput.placeholder = "Search your videos, e.g. \u201cstudy with me\u201d";
    searchInput.setAttribute("aria-label", "Search your Watch Later videos");

    // Keep YouTube's keyboard shortcuts from reacting while typing here.
    ["keydown", "keypress", "keyup"].forEach(type => {
      searchInput.addEventListener(type, event => event.stopPropagation());
    });

    let searchTimer = null;

    searchInput.addEventListener("input", () => {
      clearTimeout(searchTimer);

      searchTimer = setTimeout(() => {
        query = searchInput.value.trim();
        render();
      }, 150);
    });

    search.appendChild(searchInput);

    const progress = document.createElement("div");
    progress.className = "ww-progress";

    const progressBar = document.createElement("div");
    progressBar.className = "ww-progress-bar";
    progress.appendChild(progressBar);

    const filters = document.createElement("div");
    filters.className = "ww-filters";

    const grid = document.createElement("div");
    grid.className = "ww-grid";

    root.append(header, progress, search, filters, grid);

    native.parentElement.insertBefore(root, native);

    if (enabled) {
      native.classList.add("ww-native-hidden");
    } else {
      root.classList.add("ww-off");
    }

    syncPowerButton(root);
    applyTheme();

    return root;
  }

  function setStatus(message, percentage = null) {
    const root = document.getElementById("watchwise-root");
    if (!root) return;

    const status = root.querySelector(".ww-status");
    if (status) status.textContent = message;

    const progress = root.querySelector(".ww-progress");
    const bar = root.querySelector(".ww-progress-bar");

    if (percentage === null) {
      progress.style.display = "none";
    } else {
      progress.style.display = "block";
      bar.style.width = `${Math.min(100, percentage)}%`;
    }
  }

  // --------------------------------
  // CARD MENU (the three dots)
  // --------------------------------

  async function removeFromWatchLater(video) {
    const action = video.setVideoId
      ? { action: "ACTION_REMOVE_VIDEO", setVideoId: video.setVideoId }
      : { action: "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", removedVideoId: video.id };

    const { data } = await postBrowse(
      { playlistId: "WL", actions: [action] },
      "browse/edit_playlist"
    );

    if (data?.status !== "STATUS_SUCCEEDED") {
      throw new Error(
        getYouTubeError(data) ||
        `YouTube did not confirm the removal (${data?.status || "no status"})`
      );
    }

    videos.delete(video.id);
    if (reportedCount) reportedCount--;
    render();
  }

  function closeMenu() {
    if (openMenu) openMenu.remove();
    openMenu = null;
  }

  function buildMenu(video) {
    const menu = document.createElement("div");
    menu.className = "ww-menu";
    menu.dataset.id = video.id;
    menu.setAttribute("role", "menu");

    // Clicks inside the menu must not open the video (cards are links).
    menu.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
    });

    const item = (label, danger = false) => {
      const button = document.createElement("button");
      button.className = "ww-menu-item" + (danger ? " ww-danger" : "");
      button.type = "button";
      button.setAttribute("role", "menuitem");
      button.textContent = label;
      return button;
    };

    const showMain = () => {
      const copy = item("Copy link");
      const remove = item("Remove from Watch Later", true);

      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(video.url);
          copy.textContent = "Link copied";
          setTimeout(closeMenu, 700);
        } catch {
          window.prompt("Copy this link:", video.url);
          closeMenu();
        }
      });

      remove.addEventListener("click", showConfirm);
      menu.replaceChildren(copy, remove);
    };

    const showConfirm = () => {
      const note = document.createElement("p");
      note.className = "ww-menu-note";
      note.textContent = "Remove this video from your Watch Later playlist?";

      const yes = item("Remove", true);
      const no = item("Cancel");

      yes.addEventListener("click", async () => {
        yes.disabled = true;
        yes.textContent = "Removing...";

        try {
          await removeFromWatchLater(video);
          closeMenu();
        } catch (error) {
          console.error("WatchWise remove failed:", error);
          note.textContent = `Couldn't remove it: ${error.message}`;
          yes.disabled = false;
          yes.textContent = "Try again";
        }
      });

      no.addEventListener("click", showMain);
      menu.replaceChildren(note, yes, no);
    };

    showMain();
    return menu;
  }

  function createMenuButton(video, host) {
    const button = document.createElement("button");
    button.className = "ww-card-menu-btn";
    button.type = "button";
    button.textContent = "\u22EE";
    button.setAttribute("aria-label", `More options for ${video.title}`);
    button.setAttribute("aria-haspopup", "menu");

    button.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();

      if (openMenu && openMenu.dataset.id === video.id) {
        closeMenu();
        return;
      }

      closeMenu();
      openMenu = buildMenu(video);
      host.appendChild(openMenu);
    });

    return button;
  }

  document.addEventListener("click", event => {
    if (
      openMenu &&
      !openMenu.contains(event.target) &&
      !event.target.closest?.(".ww-card-menu-btn")
    ) {
      closeMenu();
    }
  }, true);

  document.addEventListener("keydown", event => {
    if (event.key === "Escape") closeMenu();
  });

  // --------------------------------
  // THEME (light / dark, following YouTube)
  // --------------------------------

  function detectTheme() {
    if (document.documentElement.hasAttribute("dark")) return "dark";

    // Otherwise judge by the page's real background color.
    try {
      const element = document.querySelector("ytd-app") || document.body;
      const match = getComputedStyle(element).backgroundColor
        .match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/);

      if (match && (match[4] === undefined || Number(match[4]) > 0.5)) {
        const brightness =
          (Number(match[1]) * 299 +
           Number(match[2]) * 587 +
           Number(match[3]) * 114) / 1000;

        return brightness < 128 ? "dark" : "light";
      }
    } catch {
      // Fall through to the browser setting.
    }

    return window.matchMedia?.("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }

  function applyTheme() {
    const root = document.getElementById("watchwise-root");
    if (root) root.dataset.theme = detectTheme();
  }

  // YouTube toggles the "dark" attribute when you change theme.
  new MutationObserver(applyTheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["dark"]
  });

  window.matchMedia?.("(prefers-color-scheme: dark)")
    .addEventListener?.("change", applyTheme);

  // --------------------------------
  // ON / OFF SWITCH
  // --------------------------------

  function syncPowerButton(root) {
    const button = root?.querySelector(".ww-power");
    if (!button) return;

    button.textContent = enabled ? "Turn off" : "Turn on WatchWise";
    button.title = enabled
      ? "Show YouTube\u2019s normal Watch Later list"
      : "Organize this playlist with WatchWise";
    button.setAttribute("aria-pressed", String(enabled));
  }

  function setEnabled(next) {
    enabled = next;

    try {
      localStorage.setItem("watchwise:enabled", next ? "1" : "0");
    } catch {
      // Storage can be unavailable; the choice then lasts for this visit only.
    }

    closeMenu();

    const root = document.getElementById("watchwise-root");

    if (!next) {
      runId++; // Stop any indexing that is still running.
      loading = false;
      nativePlaylist?.classList.remove("ww-native-hidden");
      root?.classList.add("ww-off");
      syncPowerButton(root);
      return;
    }

    if (root && videos.size > 0 && fullLoaded) {
      root.classList.remove("ww-off");
      nativePlaylist?.classList.add("ww-native-hidden");
      syncPowerButton(root);
      render();
      return;
    }

    // Nothing usable was loaded yet: start fresh.
    reset();
    initialize();
  }

  // --------------------------------
  // VIDEO RENDERING
  // --------------------------------

  // Search: ignores filler words ("with", "me"), matches word beginnings so
  // "study" also finds "studying", and lists exact-phrase matches first.
  function runSearch(text) {
    const queryWords = titleWords(text);
    const content = queryWords.filter(word =>
      CJK.test(word) || (word.length > 2 && !STOP_WORDS.has(word))
    );

    const needed = content.length ? content : queryWords;
    const phrase = queryWords.join(" ");
    const exact = [];
    const related = [];

    videos.forEach(video => {
      if (!video._searchWords) {
        video._searchWords = titleWords(`${video.title} ${video.channel}`);
        video._searchText = video._searchWords.join(" ");
      }

      const matches = needed.every(term =>
        video._searchWords.some(word => word.startsWith(term)) ||
        (CJK.test(term) && video._searchText.includes(term))
      );

      if (!matches) return;

      if (phrase && ` ${video._searchText} `.includes(` ${phrase} `)) {
        exact.push(video);
      } else {
        related.push(video);
      }
    });

    return { list: [...exact, ...related], exact: exact.length };
  }

  function makeChip(label, count = null) {
    const button = document.createElement("button");

    button.className = "ww-chip";
    button.type = "button";
    button.textContent = label;

    if (count !== null) {
      const badge = document.createElement("span");
      badge.textContent = ` ${count}`;
      badge.style.opacity = "0.6";
      button.appendChild(badge);
    }

    if (selectedCategory === label && !query) {
      button.classList.add("ww-active");
    }

    button.addEventListener("click", () => {
      selectedCategory = label;
      query = "";

      const input = document.querySelector("#watchwise-root .ww-search-input");
      if (input) input.value = "";

      render();
    });

    return button;
  }

  function render() {
    const root = document.getElementById("watchwise-root");
    if (!root) return;

    const filters = root.querySelector(".ww-filters");
    const grid = root.querySelector(".ww-grid");

    filters.replaceChildren();
    grid.replaceChildren();

    const counts = new Map();
    videos.forEach(video => {
      counts.set(video.category, (counts.get(video.category) || 0) + 1);
    });

    const names = [...new Set(categories.map(c => c.name))]
      .sort((a, b) => (counts.get(b) || 0) - (counts.get(a) || 0));

    filters.appendChild(makeChip("All", videos.size));

    names.forEach(name => {
      filters.appendChild(makeChip(name, counts.get(name) || 0));
    });

    if (categories.length) {
      filters.appendChild(makeChip("Other", counts.get("Other") || 0));
    }

    // A search looks through every video; otherwise the chip decides.
    const search = query ? runSearch(query) : null;
    const terms = search ? [query] : [];

    const selected = search
      ? search.list
      : [...videos.values()].filter(video =>
          selectedCategory === "All" || video.category === selectedCategory
        );

    if (!selected.length) {
      const empty = document.createElement("p");
      empty.className = "ww-empty";
      empty.textContent = terms.length
        ? "No videos match your search."
        : "No videos in this category.";
      grid.appendChild(empty);
    }

    const fragment = document.createDocumentFragment();

    selected.forEach(video => {
      const card = document.createElement("a");

      card.className = "ww-card";
      card.href = video.url;
      card.target = "_blank";
      card.rel = "noopener noreferrer";

      const image = document.createElement("img");
      image.className = "ww-thumbnail";
      image.loading = "lazy";
      image.alt = video.title;
      image.src = video.thumbnail;

      image.addEventListener("error", () => {
        image.src =
          `https://i.ytimg.com/vi/${video.id}/mqdefault.jpg`;
      }, { once: true });

      const details = document.createElement("div");
      details.className = "ww-card-details";

      const title = document.createElement("h3");
      title.textContent = video.title;

      const meta = document.createElement("p");
      meta.className = "ww-card-meta";
      meta.textContent = [video.duration, video.category]
        .filter(Boolean)
        .join(" · ");

      details.append(title, meta, createMenuButton(video, details));
      card.append(image, details);
      fragment.appendChild(card);
    });

    grid.appendChild(fragment);

    let message =
      `${selected.length} videos shown · ${videos.size} collected`;

    if (search) {
      message += ` · searching “${query}”`;

      if (search.exact && search.exact < search.list.length) {
        message += ` (${search.exact} contain the exact phrase, listed first)`;
      }
    }

    if (loading) {
      message += " · Indexing the rest in the background";
    } else if (fullLoaded) {
      message +=
        reportedCount && videos.size < reportedCount
          ? ` · Indexed all ${videos.size} visible videos (YouTube counts ${reportedCount}; unavailable videos are hidden)`
          : " · Playlist fully indexed";
    } else if (loadError) {
      message += ` · ${loadError}`;
    }

    setStatus(message);
    updateDiagnosticButton();
  }

  // Shows a button that copies non-private troubleshooting info (no video
  // titles, no cookie values) whenever something went wrong.
  function diagnosticText() {
    return JSON.stringify({
      build: BUILD,
      error: loadError,
      collected: videos.size,
      reportedByYouTube: reportedCount,
      fullLoaded,
      ...diag,
      cookiesPresent: {
        SAPISID: Boolean(getCookie("SAPISID")),
        "1PAPISID": Boolean(getCookie("__Secure-1PAPISID")),
        "3PAPISID": Boolean(getCookie("__Secure-3PAPISID"))
      },
      userAgent: navigator.userAgent,
      language: navigator.language,
      page: location.pathname + location.search
    }, null, 1);
  }

  function updateDiagnosticButton() {
    const root = document.getElementById("watchwise-root");
    const status = root?.querySelector(".ww-status");
    if (!status) return;

    let button = root.querySelector(".ww-diag");

    if (!loadError) {
      if (button) button.remove();
      return;
    }

    if (button) return;

    button = document.createElement("button");
    button.className = "ww-view-btn ww-diag";
    button.type = "button";
    button.textContent = "Copy diagnostic info";
    button.style.marginTop = "8px";

    button.addEventListener("click", async () => {
      const text = diagnosticText();

      try {
        await navigator.clipboard.writeText(text);
        button.textContent = "Copied. Paste it to the developer.";
      } catch {
        window.prompt("Copy this and send it to the developer:", text);
      }
    });

    status.after(button);
  }

  // --------------------------------
  // FULL PLAYLIST INDEXING
  // --------------------------------

  async function loadEntirePlaylist() {
    if (loading || fullLoaded) return;

    if (!continuation) {
      fullLoaded = true;
      render();
      return;
    }

    const run = runId;
    loading = true;
    let pages = 0;
    let emptyPages = 0;

    try {
      while (continuation && pages < MAX_PAGES && run === runId) {
        const previousCount = videos.size;

        await fetchNextPage();
        if (run !== runId) return;

        if (videos.size <= previousCount) {
          emptyPages++;

          if (continuation && emptyPages >= 3) {
            throw new Error(
              "Several playlist pages in a row added no new videos."
            );
          }
        } else {
          emptyPages = 0;
        }

        pages++;
        classifyVideos();

        if (pages % RENDER_EVERY === 0) {
          render();

          setStatus(
            `Indexing playlist · ${videos.size} videos collected`,
            Math.min(95, pages / MAX_PAGES * 100)
          );
        }

        await sleep(PAGE_DELAY);
      }

      if (continuation && run === runId) {
        throw new Error(
          "Stopped at the safety limit. The playlist may be larger than expected."
        );
      }

      if (run === runId) {
        fullLoaded = true;
        loadError = null;

        // Rebuild topics from the COMPLETE collection, not the first sample.
        try {
          discoverTopics([...videos.values()]);
          if (
            selectedCategory !== "All" &&
            selectedCategory !== "Other" &&
            !categories.some(c => c.name === selectedCategory)
          ) {
            selectedCategory = "All";
          }
        } catch (topicError) {
          console.error("WatchWise topic discovery failed:", topicError);
          loadError = `Topic discovery failed: ${topicError.message}`;
        }

        classifyVideos();

        const sizes = {};
        videos.forEach(v => {
          sizes[v.category] = (sizes[v.category] || 0) + 1;
        });

        log("WatchWise categories from", videos.size, "videos:", sizes);
        log(
          "WatchWise collection check: collected", videos.size,
          "| YouTube reports", reportedCount,
          "| skipped items", stats.skipped,
          "| duplicates", stats.duplicates
        );

        log(
          "WatchWise: Full playlist indexed:",
          videos.size
        );
      }

    } catch (error) {
      if (run !== runId) return;
      console.error("WatchWise indexing error:", error);
      loadError = `Stopped at ${videos.size} videos: ${error.message}`;
      diag.error = error.message;
    } finally {
      if (run === runId) {
        loading = false;
        render();
      }
    }
  }

  // --------------------------------
  // INITIALIZATION
  // --------------------------------

  async function initialize() {
    if (!isWatchLater()) return;

    const root = createInterface();
    if (!root) return;

    // Switched off: leave YouTube's own list alone and do no work.
    if (!enabled) return;

    const run = runId;

    try {
      let loaded = false;
      const sourceErrors = [];

      const sources = [
        ["API", fetchFirstPage],
        ["page HTML", fetchPageHtmlData],
        ["page data", async () => {
          let data = window.ytInitialData;

          for (let i = 0; !data && i < 20; i++) {
            await sleep(300);
            data = window.ytInitialData;
          }

          // Only trust page data that belongs to Watch Later.
          if (data && !/list=WL|"playlistId":"WL"/.test(JSON.stringify(data))) {
            throw new Error("page data is not for Watch Later");
          }

          return data;
        }]
      ];

      for (const [name, load] of sources) {
        try {
          const data = await load();
          if (run !== runId) return;

          if (data && readInitialPlaylist(data)) {
            loaded = true;
            diag.firstPageSource = name;
            log("WatchWise first page source:", name);
            break;
          }

          sourceErrors.push(`${name}: no videos found`);
        } catch (error) {
          if (run !== runId) return;
          sourceErrors.push(`${name}: ${error.message}`);
          console.warn(`WatchWise first page (${name}) failed:`, error.message);
        }
      }

      diag.sourceErrors = sourceErrors;

      if (!loaded) {
        throw new Error(
          "Could not read your Watch Later playlist (" +
          sourceErrors.join("; ") + ")."
        );
      }

      // Discover categories using the newest sample.
      let pages = 0;
      let sampleFailed = false;

      try {
        while (
          videos.size < SAMPLE_SIZE &&
          continuation &&
          pages < 20
        ) {
          await fetchNextPage();
          if (run !== runId) return;
          pages++;
        }
      } catch (error) {
        if (run !== runId) return;

        // Keep what was loaded instead of showing nothing.
        console.error("WatchWise paging error:", error);
        sampleFailed = true;
        diag.error = error.message;
        loadError =
          `Showing ${videos.size} videos; loading the rest failed: ${error.message}`;
      }

      const sample = [...videos.values()].slice(0, SAMPLE_SIZE);

      if (sample.length >= 15) {
        setStatus(
          `Discovering topics from ${sample.length} recent videos...`
        );

        discoverTopics(sample);
      } else {
        log("WatchWise: too few videos to discover topics:", sample.length);
        categories = [];
      }

      classifyVideos();

      selectedCategory = "All";
      render();

      // Continue indexing the rest in the background.
      if (sampleFailed) {
        render();
      } else if (continuation) {
        loadEntirePlaylist();
      } else {
        fullLoaded = true;
        render();
      }

    } catch (error) {
      if (run !== runId) return;
      console.error("WatchWise initialization:", error);
      loadError = error.message;
      diag.error = error.message;
      setStatus(`Unable to initialize: ${error.message}`);
      updateDiagnosticButton();
    }
  }

  // --------------------------------
  // RESET AND YOUTUBE NAVIGATION
  // --------------------------------

  function reset() {
    runId++;
    closeMenu();

    nativePlaylist?.classList.remove("ww-native-hidden");

    document.getElementById("watchwise-root")?.remove();

    videos.clear();
    videos = new Map();

    categories = [];
    vocabulary = new Map();
    reportedCount = null;
    diag = {};
    stats = { skipped: 0, duplicates: 0 };

    continuation = null;
    clickTrackingParams = null;

    fullLoaded = false;
    loading = false;
    loadError = null;

    selectedCategory = "All";
    query = "";
    nativePlaylist = null;
  }

  let navigationTimer = null;

  function navigate() {
    clearTimeout(navigationTimer);
    reset();

    if (isWatchLater()) {
      navigationTimer = setTimeout(initialize, 1200);
    }
  }

  if (DEBUG) {
    // In the console run: copy(WatchWiseDebug.report())
    window.WatchWiseDebug = {
      report() {
        const all = [...videos.values()];
        const counts = {};
        all.forEach(v => { counts[v.category] = (counts[v.category] || 0) + 1; });

        const pick = (list, n) =>
          [...list].sort(() => Math.random() - 0.5).slice(0, n)
            .map(v => `${v.title} | ${v.channel || "?"}`);

        return JSON.stringify({
          build: BUILD,
          total: all.length,
          withChannel: all.filter(v => v.channel).length,
          counts,
          otherSample: pick(all.filter(v => v.category === "Other"), 40),
          perCategory: Object.fromEntries(
            Object.keys(counts)
              .filter(name => name !== "Other")
              .map(name => [name, pick(all.filter(v => v.category === name), 5)])
          )
        }, null, 1);
      }
    };
  }

  navigationTimer = setTimeout(initialize, 1200);

  document.addEventListener(
    "yt-navigate-finish",
    navigate
  );

  window.addEventListener("popstate", navigate);

})();