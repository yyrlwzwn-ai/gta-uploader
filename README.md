# gta-uploader

Uploads one video from `queue/` to YouTube and Instagram three times a day (GitHub Actions).

- `queue/` - videos waiting to be uploaded, each with a `.json` file (title, caption). Uploaded in name order.
- `posted/` - records of what was uploaded (the video file itself is removed after upload).
- `log.txt` - result of every run.
- To pause: Actions tab > "Upload next video" > "..." > Disable workflow.
- To run now: Actions tab > "Upload next video" > Run workflow.

Secrets needed (Settings > Secrets and variables > Actions): `CONFIG_JSON`, `CLIENT_SECRET_JSON`, `YOUTUBE_TOKEN_JSON`.
