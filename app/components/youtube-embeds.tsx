import type { ReactNode } from "react";
import { t } from "../i18n";
import { youtubeEmbedUrl, youtubeVideos, type YoutubeVideo } from "../lib/youtube";

/** A player for each YouTube video among `links`, like a chat app shows them. The player is youtube-nocookie.com. */
export function YoutubeEmbeds({ links }: Readonly<{ links: readonly string[] }>): ReactNode {
  const videos: YoutubeVideo[] = youtubeVideos(links);
  if (videos.length === 0) return null;
  return (
    <div className="youtube-embeds">
      {videos.map((video: YoutubeVideo) => (
        <iframe
          key={video.id}
          className="youtube-embed"
          src={youtubeEmbedUrl(video)}
          title={t("common.youtubeVideo")}
          loading="lazy"
          allow="accelerometer; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
          referrerPolicy="strict-origin-when-cross-origin"
          allowFullScreen
        />
      ))}
    </div>
  );
}
