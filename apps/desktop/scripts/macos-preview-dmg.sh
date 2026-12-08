#!/usr/bin/env bash
# Package the same signed app that Tauri used for the preview updater archive.
set -euo pipefail

app=${1:?expected a signed .app path}
output=${2:?expected an output .dmg path}
stage=$(mktemp -d "${TMPDIR:-/tmp}/coruby-preview-dmg.XXXXXX")
trap 'rm -rf "$stage"' EXIT

ditto "$app" "$stage/$(basename "$app")"
ln -s /Applications "$stage/Applications"
mkdir -p "$(dirname "$output")"
hdiutil create -ov -fs HFS+ -format UDZO -volname "CoRuby" -srcfolder "$stage" "$output"
