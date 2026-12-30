# Architecture

## Overview
Node 22.5+ ESM/Express 5/node:sqlite; vanilla SPA+JSON API, no bundler. Dev serves public/; esbuild (scripts/build-assets.mjs) emits preferred dist/public/. SQLite: catalog/providers/watchlist/progress/reports/caches. Playback: signed proxy/direct or iframe embeds.

## Server
- index.js: boot/listen; keep streams alive.
- app.js: Express; ApiError {error:{code,message}}, 128 KB JSON cap; CSP/security/cookie; static public/+vendor hls/dash; resolvePublicDir() prefers dist/public/ (PUBLIC_DIR overrides); shell stamp, gzip, per-encoding ETag/304, explicit /index.html, SPA fallback.
- config.js: import side effects: root .env (real wins), DATA_DIR from repo root, data/secret.key/admin-token.txt; empty TMDB_API_KEY=/TMDB_READ_TOKEN= disables TMDB.
- db.js: node:sqlite at import; inline ALTER TABLE migrations; adding titles.cast_members clears detail_synced_at.
- routes/api.js public API; routes/admin.js bearer admin; catalog.js home/browse/search/detail/sources, CW, TMDB sync/import, Stremio resolve.
- providers.js: CRUD, seeded embeds v1-v4, templates; resolveSources probes (STREAM_CHECK_CONCURRENCY=6); signs proxy url, HLS/DASH manifestProxyUrl (m:1), header-free directUrl.
- util.js: ApiError, slugify, strict toInt, MAX_SEASON/MAX_EPISODE, mapWithConcurrency.
- tmdb.js: TMDB_API_BASE; find/search/trending/popular/top-rated/discover/details/seasons; detail movie videos/external_ids/credits, TV +aggregate_credits.
- streamcheck.js: playability gate; ffprobe optional (else container/content-type) via auth loopback proxy (SSRF); >=1 video+audio if present, ignore attached_pic; cache codecs in stream_checks.codecs; unknown explicit video/* rejected, generic by extension; kinds hls|dash|mp4|webm|mkv|mov (mov/mkv stay, m4v->mp4).
- waf.js: advisory embed WAF/framing probe; annotateEmbedSources concurrency 4.
- dash.js: bounded MPD validator/rewriter; static single-Period unencrypted VOD only; live/multi-Period/DRM/DOCTYPE->DashError not_dash|dash_unsupported|manifest_too_large; offset-splice rewrite templates/media/BaseURL; unsafe refs and isSafeTemplateValue %/./... rejected.
- proxy.js/auth.js: HMAC-token proxy (<=24576), SSRF guard; /api/proxy/p/:token/*splat validates raw suffix one decode (no double-encoded separators/controls/traversal), pins origin/query, confines templates; HLS/DASH rewrite keeps $...$+__rrpN__ sentinels. m:1 manifest-only validates/rewrites absolute direct refs, GET/no Range/dl=1/cache, rejects path route, errors hls_unsupported|dash_unsupported|not_manifest|not_hls|not_dash|manifest_too_large|upstream_error. s:1 sanitized WebVTT only (<=2 MiB, strips tags, SRT->VTT, SSRF, rejects path, no media/cache/tail). Byte/tail caches; idle watchdog. Flags x cross-host nested rewrite (public URLs, SSRF/request), m, s, b (directory-scoped path token; exact file tokens rejected on path route beyond exact URL); default same-site/PROXY_ALLOW_HOSTS; m/s rejected path proxy (resolvePathProxyTarget rejects m; route 403 bad_token).
- stremio-media.js link prep/probes; memory.js admin snapshot.

## Client
- app.js: routes /,/movies,/series,/anime,/search,/title/:slug,/watch/:slug,/list,/admin; Admin links target="_blank" rel="noopener" outside SPA keep player mounted; boot prefetch; lazy admin.js/settings.js.
- api.js: /api/* 30 s timeout; withTimeoutSignal chains caller+timeout, separates timeout/caller abort, cleans timers/listeners; ApiError network|timeout, caller AbortError; api.admin.* optional signals.
- ui.js: h() filters href/src/poster via isSafeMediaUrl; icons/toasts/modals, closeAllModals(); createMenuSelect ARIA listbox (keyboard, outside/Escape, flip, clampMenuLeft)+closeMenuSelects(); Escape closes topmost modal only.
- views.js home/browse/search/title/list/watch; swr-cache.js createSwrCache home, createKeyedSwrCache catalog; player.js <video>+lazy hls.js/dash.js+iframe embeds.
- prefs.js: rr_prefs_v1; subtitle summary dedupes to counts (English(5), Spanish); failed writes keep per-storage WeakMap fallback.
- settings.js: Stremio below prefs grid/above auto-switch+Favorite providers; refresh/edit preserve Enabled, migrate favorite on base change, unchanged on failure; new addons auto-enable when master on; single-open; abort-close fetch.
- stremio.js pure URL/manifest/filter/planning/enrichment helpers; admin.js view AbortController, disposal/AbortError guards DOM/toast/401.

## Shell, caches, rendering
- CSS: public/css/app.css sole source; public/index.html one <style>+<!-- INLINE_APP_CSS -->; dev stamps, build minifies dist/public/index.html; no external/duplicate/deferred CSS.
- Caching: memory shell cache (SPA+/index.html) and /js,/css,/vendor/hls.min.js by path/change; gzip+per-encoding ETag/304, Vary: Accept-Encoding; shared ?v= release (20261230-10, bump module changes) no-cache; images public, max-age=604800.
- Boot/prefetch: visible / or /index.html w/o active Stremio row prefetches api.home+api.list+api.config->pendingHomePrefetch->ctx.homePrefetch->homeView; abort config failure/dispose; fallback consumes once or fetches; hidden defers/aborts catalog/default, resumes visibility; late completions skip DOM/toast.
- Home SWR: homeDataCache 15 s; lazy loadDefaultHome() only no Stremio row/prefs off; paint .home-default+bg revalidate (keep cache), repaint only signature change; CW removal/progress saves update/clear cache; home/detail/list/watch await pending saves <=3 s; in-page/destroy await api.saveProgress; pagehide keepalive sendProgressBeacon.
- Stremio SWR: stremioCatalogCache (createKeyedSwrCache, 60 s fresh, 128 LRU), key addon.base+catalog.type+catalog.id; cached paint; stale no-store revalidate+abort concurrency 6; success replaces, stale fail keeps+warns, abort untouched; only empty success cached; session-only; rows suppress /api/home+/api/list; all fail/empty->fallback once.
- Deferral/rendering: current-season Prev/Next+player immediate; adjacent lookups later update nav+setAdjacentEpisodes/Media Session/countdown; reload restore only first watch view; resolveSources concurrency 6 stable provider order direct before embed; annotateEmbedSources (/api/titles/:slug/sources?embedProbe=1) concurrency 4, 30-min cache; hidden-tab quiet; CSS no smooth scroll/snap/card content-visibility.

## Catalog, TMDB, detail
- Browse: /movies,/series,/anime->browseView type movie|series|anime; others load /api/config; section loads /api/titles?type=...+/api/genres?type=....
- Sync: refreshCollections({force,type}); /api/titles+/api/genres call ensureTypeCatalog(type); freshness meta.collections_synced_at:<type>; per-type dedupe collectionSync; failed sync leaves marker unset+collections_retry_after:<type> 5-min backoff; POST /api/admin/sync forces all 3; collectionsSyncedAt().
- Home/anime: getHome() awaits refreshCollections() with TMDB, returns populated rows+movie billboard; unconfigured {billboard:[],rows:[],tmdb:false}; no demo catalog (migration purges legacy demo rows; seed embeds only). ANIME_COLLECTIONS (trending_anime TV Animation+Japanese popularity, popular_anime_movies movie same, top_anime TV rating) store movie/series; anime browse/genres membership; home links /anime.
- Continue Watching: grouped by title; latest unfinished wins; finished series advances next (preserving newer later unfinished, skipping finished next, else 0% next-up); finished finales/movies drop.
- Cast: titles.cast_members JSON <=10 names; TV prefers aggregate_credits.cast else credits.cast; upsertTitle preserves cast; serializeTitle cast:string[]; /title/:slug .detail-cast only non-empty.
- Episode scroll: .ep-list flex column/non-shrinking .ep-card; >10 seasons measure 10th card->inline max-height+.is-scrollable on focusable tabindex="0".

## Stremio

### Settings/activation
rr_prefs_v1: stremioEnabled default off, stremioAddons max 20, stremioTimeoutSec 5-180 default 60. Add validates https://, browser fetchManifest, normalizeManifest enabled:false, rejects duplicates, enables matching draft master. activeStremioAddons(value,masterEnabled) empty unless master+enabled; save emits rr:prefs-changed.

### Home catalogs
- selectStremioCatalogs(activeAddons): <=24 addon-major, honors catalog.types, skips required extras (extra[].isRequired/legacy), <=12/addon; fetch {base}/catalog/{type}/{catalogId}.json (15 s, 8 MiB), <=20 unique metas (catalogMeta), concurrency 6.
- Takeover/fallback: .home-default vs .stremio-home; shell immediate, Stremio first; any row (same-tick cache/loading) hides/empties .home-default, no /api/home+/api/list; all fail/empty/disabled shows cached loadDefaultHome()/skeleton then one fetch+note.
- Card open: direct imdbId/tmdbId, never genericId; missing+generic (mal:/kitsu:/tvdb:)->addon /meta/<type>/<id> then api.resolveStremio; stremioResolveCache->/title/<slug>; pref signature rerenders/aborts, cache survives.
- Extras: normalizeCatalogExtras keeps genre<=60, search, skip; other required extras skip catalog; drop placeholder-only genres (None); no real genres hides menu/wrapper. catalogGenreChoices: declared All first/default; else manifest default or first real genre (never synthetic All); placeholder-only hides menu/wrapper; required zero-option keeps hidden genre=All fallback. Inline /catalog/.../<k>=<v>...json; > toggles .row.is-expanded (collapsed hides Load more; expanded appends deduped hasMore/nextSkip).
- Anime/generic: anime/anime.movie/anime.series fetch /catalog/anime/...; type from meta movie|series (catalogMediaType fallback); generic fallback-only: addon /meta/<type>/<id>.json then /api/stremio/resolve; server only series tvdb:<id> via TMDB /find (external_source=tvdb_id), others 400 unsupported_id; valid IMDb/TMDB ignores wrapper; both->IMDb.

### Watch-page sources
- planStremioStreams: base ID per addon (IMDb if allowed else tmdb:<id>), series :season:episode; filter stream resource/type/idPrefixes; preferred IMDb if eligible else TMDB. startStremioFor parallel/addon, own stremioTimeoutSec timer aborting stremio-timeout, shared teardown.
- Retry: fetchAddonJson <=3 attempts only network/CORS; abort-aware delays [180,420] ms+_rr_retry=<attempt>-<timestamp>; HTTP/JSON/size/timeout/abort never retried.
- Streams: cap 100 scanned/addon, 300 total; allow HTTPS HLS/MP4/WebM/MKV incl S3 response-content-*; block unsupported ext/content; unknown/extensionless resolver:'probe'; dedupe local+stremioSeenUrls; sourceFromStream sanitized 9-header allowlist; enrichStremioSources->append+player.addSources; timeout covers fetch+prep; failed/late dropped.
- Enrichment: batches {url,resolve,headers?} <=20/<=96 KB to /api/stremio/proxy, concurrency 2; accept only same-origin /api/proxy?t=<b64url>.<b64url>+kind hls|dash|mp4|webm|mkv|mov; keep id/order/provider, URL/kind/needsResolve:false/resolvedFrom; directUrl only valid parseAllowedUrl; HLS/DASH manifestProxyUrl strict signed differs url; subtitle s:1 strict signed only, raw never survives; batch failure stops scheduling+aborts siblings; dedupe/prune resolvedFrom||url.
- Pickers/prefs: .source-select local/embed only; per-addon Stremio menus by providerId via .stremio-status-row (pending|ok|empty|timeout|error|cancelled)+addon star; selection updates activeSourceIndex/player.selectSource/meta; star toggles stremio-<fnv8> favorite (rr:prefs-changed); no locals->pending panel. Reload aborts batch, frees seen links, keeps old on fail, clears empty/stale by status. Pref change prunes inactive via removeSources; none->destroy+no-source panel; active return->fetch+ensurePlayer; removeSources loads next untried or tears down.
- Reload restore: store {id,resolvedFrom?} in sessionStorage['rr_watch_source_v1:<detail.id>:<season>:<episode>'] (movies :movie) on source change; read only on reload nav (Navigation Timing reload; legacy type 1); raw-index match else preference rank; late Stremio addSources(...,{preferredId}) if idle/failed or selectSource(match); pending locals don't overwrite; manual clears pendingRestore; no-match settles active; none waits.

### Server link prep
POST /api/stremio/proxy (routes/api.js->resolveStremioItems in stremio-media.js):
1. items 1-20 else 400 bad_request; response close aborts.
2. Item: HTTPS, no credentials, <=8192 chars; sanitized headers.
3. Direct media (.m3u8/.mpd/.mp4/.m4v/.mov/.webm/.mkv, extensionless S3 response-content-*, manifest hints) signs via signProxyToken(url,headers,ttl,{crossHost:true}), never fetched regardless resolve; unsupported ext/content->Unsupported stream link. before fetch. Adds manifestProxyUrl (crossHost:true,manifestOnly:true) for HLS/DASH, directUrl only empty headers.
4. resolve!==false for known pages/unknown/extensionless: PenguPlay /play/, PixelDrain /api/file/, HubCloud /drive|file/, HubDrive /file/, FshareTV /api/media/, Cno /api/s/.../(movie|series)/, *.workers.dev/d/; other non-media resolver:'probe'. fetchUpstream: 5-hop redirects w/SSRF/hop, HTML cap 384 KiB, direct before intermediates, <=4 probes/page+2 hub hops; validate content-type/disposition/query/ext; sign final only.
5. Results {ok:true,url:'/api/proxy?t=...',kind,manifestProxyUrl?,directUrl?} or {ok:false,error}, input order; 60 s cache <=256 keyed resolver+URL+headers re-signs tokens; 9 s/item, concurrency 4; failures don't reject batch.

### Server resolve
POST /api/stremio/resolve (routes/api.js->resolveStremioTitle in catalog.js): validate type movie|series, imdbId tt+5-12 digits, positive tmdbId, and/or genericId (fallback-only without IMDb/TMDB; series only tvdb:<id>, others 400 unsupported_id). Lookup tmdb id then imdb_id/type; conflict->IMDb. Cache stremio_imdb/tmdb/tvdb:<type>:<id>->slug. No TMDB 503 tmdb_unavailable; tmdb.find/findTvdb->importTmdb, store, {slug,title:serializeCard(row)}; else 404 not_found/502 tmdb_error; 404 misses cached 5 min memory <=512; transient retryable. Server never fetches addons.

### CSP
server/app.js: connect-src 'self' https:, media-src 'self' blob: https:, img-src 'self' data: https:; script-src 'self' (no unsafe-eval), frame-src https:, frame-ancestors 'self'.

## Player

### Controls and layout
- Controls: play/pause,+/-10 s, volume/mute, seek, captions, quality, PiP, fullscreen. showControls() removes is-idle; playing re-idles after 4 s unless menu open/scrubbing/paused/failed; throttled pointer/keys restore; leave hides only playing.
- Underbar: .player-shell wraps player+.watch-underbar; hidden w/o source; collapsed behind accessible More actions (aria-expanded) opening body (download, embed helpers, Report); download only direct mp4|webm|mkv (proxy &dl=1); destroy removes tools.
- Pickers: episode strip; subtitles via subtitleLanguageSummary (Subs English(5), Spanish). Season/source createMenuSelect (ARIA listbox, Arrow/Home/End/Escape, outside/scroll/resize close, flip, clampMenuLeft); one global menu; view/prefCleanup/router close menus+modals.
- Captions/quality: Subtitles .pc-menu: Off+hls.subtitleTracks/native video.textTracks+signed same-origin WebVTT sidecars (removed teardown/switch); manual choice per player w/o savePrefs(); default subtitleLanguage. Quality: HLS Auto(currentLevel=-1)+sorted heights; direct qualities grouped normalized quality via selectSourceForQuality/selectSource preferring same provider+language.
- Menus/click: one openMenuName ('subtitles'|'quality'); select acts/closes; outside pointerdown/Escape closes/refocuses; outside pointerdown never pauses. No single-click play/pause; dblclick fullscreen only; play/pause via buttons/Space/K/Media Session; togglePlay tracks userPaused, playing clears. Manual pick/retry {gesture:true}->gestureAutoplay immediately (progressive/native/HLS; DASH waits STREAM_ACTIVATED->tryAutoplay), bypasses saver skipAutoplay, keeps hidden guards; auto/restore/pref non-gesture.

### Transport, failover, retry
- Consent: safe directUrl distinct from url (header-free only) triggers .direct-consent; loadSource() stops before media until Play direct ('allow') or Use full proxy ('deny'); per-tab sessionStorage[DIRECT_CONSENT_KEY]=rr_direct_consent_v1.
- Chain: deny->url; approved directUrl->direct->manifestProxyUrl (HLS/DASH manifestFallback)->proxyFallback->url; header HLS/DASH w/o directUrl start manifest-only unless deny; others w/o manifestProxyUrl->url. activeTransport direct|manifest|proxy|''. failCurrent auto-advances manifest-only only (manifestFallback+toast+reload); full proxy never silent: teardownMedia({keepResume:true})+.proxy-prompt (provider/transport/reason, Use full proxy/Cancel). Use full proxy resolves source, adds only its proxyFallback, hides prompt, reloads loadSource(index,{auto:false,skipConsent:true,gesture:true}); consent unchanged. Cancel/Escape+failoverFrom(). No auto-consent timer/hidden parking. Fallback Sets reset per source (selectSource, auto-failover re-entry, tryNextFailed)+retryAll. Codec failure skips transport retries->failover. mediaAttempt invalidates stale errors. Source switch closes prompts w/o choosing; hide resets media; togglePlay ignores idle/consent/prompt/unloaded.
- Retry/reload: retryAll({gesture}) clears failed, resets Fallback Sets, hides overlay, loads current index else preferredStart, keeps resumePoint; overlay Try again/Try next gesture, programmatic non-gesture; reload restore in views.js, consent persists. Ended/replay guarded replay()->attemptPlayback() (not raw video.play()), ignores destroyed/stale, handles autoplay/codec; setAdjacentEpisodes/ticker stops countdown/hides next/restores replay when next null while ended.

### Visibility, errors, saver, libraries
- Watchdog: hidden=document.visibilityState==='hidden'; 2 s interval only while stallWatchActive() (loading/playing/visible), cleared pause/end/fail/embed/hidden/big-play idle/destroy; loading/playing/buffering checks playbackTime(), no >0.05 s progress 20 s->failCurrent('stream stalled').
- Errors: non-fatal HLS NETWORK_ERROR skipped hidden, resets FRAG_LOADED, 4 without progress->failCurrent; fatal network/media retry budgets refill FRAG_LOADED/playing; hidden fatal HLS pendingHlsError (first wins)+DASH defer until visible then recover/fail; DASH classifyDashError. Native 3->format not supported (codec failure, no retry); 2/4/unknown->source unreachable.
- Visibility: hide records wasPlayingWhenHidden only active non-embed playing (not ended/failed); pauseWhenHidden pauses w/o duplicate final beacon, stops HLS load/countdown, syncs watchdog. Visible applies pending fatal, resets counters/clock, guarded attemptPlayback() if was playing, now paused, !userPaused, not ended/failed, no prompt (big-play if blocked); HLS restarts on play. Hidden-start reruns tryAutoplay() once; ended overlay resumes countdown. Teardown/load resets flags; destroy() dismisses prompts, clears external-return timer.
- Saver: saverProfile(navigator): saveData->480p+no-autoplay; slow-2g/2g->360p+no-autoplay; 3g->720p; discharging battery <=20%->720p (re-evaluated ≤30 s). applySaverCap() caps at MANIFEST_PARSED. HLS autoStartLoad:false; startHlsLoad/stopHlsLoad track hlsStarted, load on play, stop pause/ended/hidden; autoplay-blocked stops load from Play direct. DASH permanently streaming.scheduling.scheduleWhilePaused:false. Progress saves throttle PROGRESS_SAVE_MS=30 s (final exempt; duplicate same-position within 1 s deduped).
- Lazy libraries: loadHlsLibrary/loadDashLibrary inject /vendor/hls.min.js or /vendor/dashjs.min.js, per-window in-flight, 15 s timeout, cleanup/cache clear on settle, validates Hls/dashjs.MediaPlayer; native-HLS/MP4 never load hls.js; only DASH loads dash.js; stale load ignored by mediaAttempt/currentSource; views.js imports loadPlayerModule.

### Player contracts
- addSources(extra,{preferredId}={}): append unique by id+URL; preferred match+idle/failed->load clearing failure overlay; else no source/failed->first added; else keep active source/iframe. Embed sets root.dataset.state='embed' (never idle).
- onSourceChange(index,source,{auto,manual}): notify watch; selectSource() manual, programmatic auto; manual drops reload/restore flags.
- setAdjacentEpisodes({prev?,next?}): late neighbors; refresh Media Session handlers; show Up-next countdown if ended on overlay.
- removeSources(predicate): remap state after Stremio add/remove.
