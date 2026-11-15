#!/usr/bin/env sh
# Renders the app icons from their SVG sources. Needs rsvg-convert
# (package librsvg). Re-run after editing public/icons/*.svg.
set -eu
cd "$(dirname "$0")/../public/icons"
rsvg-convert -w 192 -h 192 icon.svg -o icon-192.png
rsvg-convert -w 512 -h 512 icon.svg -o icon-512.png
rsvg-convert -w 512 -h 512 icon-maskable.svg -o icon-maskable-512.png
