# VideoCut

A Windows desktop app for downloading online videos and trimming them to the part you need.

## Features

- Paste a video link and preview it before downloading
- Choose a start and end time to keep only the part you want
- Crop the video frame
- Save snapshots and thumbnails from the video

## Requirements

- Windows
- [Node.js](https://nodejs.org/) (LTS version) and npm

## Installation

```bash
git clone https://github.com/abderrafiedada-stack/VideoCut.git
cd VideoCut
npm install
```

`npm install` runs a setup script (`scripts/download-binaries.js`) that downloads **ffmpeg** and **yt-dlp** into the `resources/bin` and `vendor` folders. These files are not stored in this repository because they are large.

## Running the App

```bash
npm start
```

## Project Structure

- `src/main/`: Electron main process (downloads, trimming, and file handling)
- `src/preload/`: Preload script that connects the main process and the UI
- `src/renderer/`: User interface (HTML, CSS, and JavaScript)
- `scripts/download-binaries.js`: Downloads ffmpeg and yt-dlp

## Third-Party Tools

- [yt-dlp](https://github.com/yt-dlp/yt-dlp) downloads videos from supported websites.
- [FFmpeg](https://ffmpeg.org/) processes and trims video files. See the license file in `resources/bin/` for its terms.

## Legal Notice

Only download videos you have the right to download, and follow the terms of service of the websites you use. This project is provided for personal use.

## License

This project is licensed under the [GNU General Public License v3.0](LICENSE).
