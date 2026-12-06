/** How an embedded URL should render, judged by its file extension (drive URLs end in the file name). */
export type MediaKind = "image" | "video" | "audio" | "other";

const VIDEO = /\.(mp4|m4v|webm|mov|ogv)$/i;
const AUDIO = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|ico|heic|svg)$/i;

export function mediaKind(url: string): MediaKind {
  let path = url.split(/[?#]/)[0];
  try {
    path = decodeURIComponent(path);
  } catch {
    /* keep raw */
  }
  if (VIDEO.test(path)) return "video";
  if (AUDIO.test(path)) return "audio";
  if (IMAGE.test(path)) return "image";
  return "other";
}
