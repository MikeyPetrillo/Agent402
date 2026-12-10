// Builds the two sample clips the video-join example joins
// (assets/fixtures/sample-clip-a.mp4, sample-clip-b.mp4): 2 s each, 320x180,
// 24 fps, H.264 in MP4, no sound, from ffmpeg's own test patterns, so the
// repo carries no clip whose provenance it cannot state.
//
//   node scripts/build-clip-fixtures.js
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const out = (name) => fileURLToPath(new URL(`../assets/fixtures/${name}`, import.meta.url));
for (const [name, pattern] of [["sample-clip-a.mp4", "testsrc"], ["sample-clip-b.mp4", "smptebars"]]) {
  execFileSync("ffmpeg", ["-hide_banner", "-v", "error", "-y", "-f", "lavfi", "-i", `${pattern}=size=320x180:rate=24:duration=2`,
    "-c:v", "libx264", "-preset", "veryslow", "-crf", "30", "-pix_fmt", "yuv420p", "-threads", "1", "-an",
    "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-movflags", "+faststart", out(name)]);
  console.log(`wrote ${name}`);
}
