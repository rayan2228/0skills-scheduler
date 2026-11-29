# 0skills-scheduler

Schedules Instagram Reels for **@000skills** (linked to the 0Skills Facebook Page), because Instagram's API can only publish *now*. GitHub Actions starts before 20:00 Dhaka, waits until each video's exact time and publishes it.

## How a post flows
1. Claude (from the `claude-videos` pipeline) pushes branch `media/<slug>` with `video.mp4` + `cover.png` and commits `queue/<slug>.json` (`slug`, `at`, `caption`, `branch`) to `main`.
2. `.github/workflows/instagram.yml` runs daily at 19:15 and 19:40 Dhaka → `scripts/ig-publish.mjs due`:
   - Reel container with `video_url` + `cover_url` = public raw.githubusercontent links to the media branch (this repo is **public** for that reason; secrets stay hidden) → Instagram fetches the video → wait until `FINISHED` → `media_publish`
   - direct (resumable) uploads with a Page token are refused by Instagram (`ProcessingFailedError` every time, Nov 2026), so they are not used
   - writes `posted/<slug>.json` (permalink) and deletes the `media/<slug>` branch. An item with a `posted/` file is never posted again.
3. A failed run → GitHub emails you; the item stays queued and is retried by the next start within 6 h of its time.

## Video format
Instagram rejects uploads outside its Reels spec. `video.mp4` on each media branch is an Instagram-safe copy made with:
```
ffmpeg -i final.mp4 -c:v libx264 -preset veryfast -profile:v high -level 4.0 -pix_fmt yuv420p -r 30 -g 60 -keyint_min 60 -sc_threshold 0 \
  -b:v 2500k -maxrate 2500k -bufsize 5000k -c:a aac -b:a 128k -ar 48000 -ac 2 -movflags +faststart video.mp4
```
(audio ≤128 kbps / 48 kHz, fixed 2 s keyframes, steady bitrate, ~50 MB for 2:45).

## Manual runs (Actions → Instagram Reels → Run workflow)
- `check` + slug: dry run — uploads and lets Instagram process the video, **does not publish**.
- `now` + slug: publish immediately.
- `due`: same as the schedule.

## Secrets
- `IG_TOKEN`: the never-expiring 0Skills **Page** token (permissions incl. `instagram_basic`, `instagram_content_publish`). Made by `ig-setup.command` in `claude-videos`.

## Cancel a scheduled post
Delete `queue/<slug>.json` (and the `media/<slug>` branch) before its time.
