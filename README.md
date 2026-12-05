# Recreating Huayuting in TurboWarp

A recreation of Huayuting built inside TurboWarp.

## How to Use

Open the project with TurboWarp. If you don't have it yet, head over to
[www.turbowarp.org](https://www.turbowarp.org). An internet connection is
required — the project won't load properly without one. Keyboard controls
are needed to play.

## Why URL Mode?

Bundling all the maps directly into the project would make it far too large.
Instead, the assets are hosted on the public web, which dramatically reduces
the project's size and memory usage. The client only downloads the map it
actually needs, on demand.

## What's Inside

The project includes the lobby area, modeled after the Chinese edition of
the game.

## Technical Details

The project uses Mojang's original textures, along with custom compression
and rendering to keep everything running smoothly.

## Project Structure

- `tw-cdn/ext/` — custom extensions
- `tw-cdn/maps/` — map data
- `花雨庭_URL版.sb3` — the TurboWarp project file
