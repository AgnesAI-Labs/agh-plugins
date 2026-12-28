# About images

The About tab asks for exactly three images, matched by name against a fixed
whitelist:

- `qq-group.png` - group contact QR code
- `douyin-group.png` - second group contact QR code
- `update-notice.jpg` - image shown with a release notice

Drop those files in this directory, or point the `aboutDir` config key (or
`WALLPAPER_ENGINE_ABOUT_DIR`) at the directory that already holds them. A name
that is not in the list is refused before any path is built, and a listed name
that is absent is reported as missing - the plugin never substitutes a
placeholder image.

The images are binary assets and are not part of the plugin package itself; the
upstream host half did not ship them either.
