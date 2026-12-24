# Synthetic video samples

All samples were generated locally with FFmpeg from its `lavfi` test patterns. No clip or sound came from real users.

- `frames-audio.mp4` uses 720 × 400 testsrc2 at 4 fps with H.264 and a 523 Hz AAC tone.
- `frames-audio.mov` uses 96 × 54 testsrc2 at 6 fps with H.264 and a 723 Hz AAC tone.
- `frames-audio.webm` uses 96 × 54 testsrc2 at 6 fps with VP9 and a 623 Hz Opus tone.
- `silent.mp4` uses 96 × 54 testsrc2 at 6 fps with H.264 and no audio stream.
- `over-duration.mp4` is the historical 61-second short-video limit fixture.
- `long-frames-audio.mp4` uses 96 × 54 testsrc2 at 2 fps with 132 seconds of H.264 and a 523 Hz AAC tone. The browser test appends a valid inert ISO BMFF `free` atom to exceed 32 MiB without putting a large test binary in Git. Playback duration and both ASR-shaped PCM segments come from the actual encoded tracks.

Only the test runner reads these files. They are not deployed in the application bundle.
