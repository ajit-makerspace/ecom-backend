# ecom-backend

## Video streaming

Multipart video uploads keep returning the original progressive video URL in `url`. When FFmpeg is installed, the same response also includes `streamUrl` and `streamingAvailable: true`; `streamUrl` serves an HLS playlist and binary MPEG-TS segments. If HLS generation is unavailable, the original URL remains usable and `streamingAvailable` is `false`.

Install FFmpeg on the API host and make `ffmpeg` available on `PATH`, or set `FFMPEG_PATH` to its executable. For browser playback, use native HLS where supported (including Safari) or a frontend HLS player such as hls.js; keep using `url` as the fallback. The public banners API adds `streamUrl` when it finds a generated playlist for the banner's original media URL. Existing videos need to be uploaded again after FFmpeg is installed; keep the upload's original `url` in the banner's `videoUrl`.
 
