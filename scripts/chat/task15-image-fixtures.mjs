// Decodable synthetic raster files, independent of browser encoders and the
// local ffmpeg installation used to generate the three 16×12 samples.
const cases = [
  ["sample.PNG", "png", "image/png",
    "iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAGklEQVR4nGM0SlnBQApgIUk1w6gG4sBwCFYADsMBbGpeOVoAAAAASUVORK5CYII="],
  ["sample.jpeg", "jpeg", "image/jpeg",
    "/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYzLjEuMTAyAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAGAQEBAAAAAAAAAAAAAAAAAAAFBhABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAwAEAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AJ0BVAH/2Q=="],
  ["sample.webp", "webp", "image/webp",
    "UklGRjYAAABXRUJQVlA4ICoAAACQAQCdASoQAAwAAgA0JaACdLoAA5gA/u4KZ/43jwK8l2V/+tt383sqAAA="],
  ["sample.gif", "gif", "image/gif",
    "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"],
];

export function imageAttachments() {
  return cases.map(([name, format, mimeType, base64]) => ({
    name, format, mimeType, base64, buffer: Buffer.from(base64, "base64"),
    size: format === "gif" ? [1, 1] : [16, 12],
  }));
}
