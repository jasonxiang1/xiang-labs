# Synthetic photo fixtures

These tiny solid-color images were generated locally with Pillow (JPEG) and macOS `sips` (HEIC). They contain no personal photographs. ExifTool added the following deliberately synthetic values to `valid.jpg` and `valid.heic`:

- `DateTimeOriginal=2024:02:29 12:34:56`
- `OffsetTimeOriginal=+05:30`
- Latitude `12.5 S`, longitude `45.25 W`

Neither image has an accuracy field. `no-metadata.jpg` is the original untagged JPEG; `date-only.jpg` has a capture date but no GPS fields. All fixtures can be committed and used without secrets or real user data.
