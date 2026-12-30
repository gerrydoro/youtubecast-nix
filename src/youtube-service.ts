import { withCache } from 'podcast-feeds';
import { z } from 'zod';

import { config } from './config';
import { channelSchema, playlistItemSchema, playlistSchema, videoSchema } from './youtube-schemas';

export const getVideoLink = (videoId: string) => `https://youtu.be/${videoId}`;

const fetchFromYouTubeApi = <TItemSchema extends z.ZodType>(
  resource: string,
  parameters: Record<string, string>,
  itemSchema: TItemSchema,
) =>
  fetch(`https://www.googleapis.com/youtube/v3/${resource}?${new URLSearchParams(parameters)}`, {
    headers: { 'X-Goog-Api-Key': config.youtubeApiKey },
  })
    .then(async (response) => {
      const data = await response.json();

      if (!response.ok) {
        throw new Error(data.error.message);
      }

      return data;
    })
    .then((data) => z.object({ items: z.array(itemSchema).default([]) }).parse(data).items)
    .catch((error) => {
      console.error(`YouTube API request failed (${resource}) - ${error.message}`);
      return [];
    });

const cacheOptions = { cacheKey: (feedId: string) => feedId, timeToLive: config.cacheTimeToLive };

export const fetchFeed = withCache(cacheOptions, async (feedId: string) => {
  if (feedId.startsWith('UC')) {
    return await fetchChannel(feedId);
  }

  if (feedId.startsWith('PL') || feedId.startsWith('UU')) {
    return await fetchPlaylist(feedId);
  }

  return undefined;
});

const fetchChannel = async (channelId: string) => {
  const [channel] = await fetchFromYouTubeApi('channels', { part: 'snippet', id: channelId }, channelSchema);

  if (!channel) {
    return undefined;
  }

  const { title, description, thumbnails } = channel.snippet;

  return {
    id: channel.id,
    name: title,
    description,
    imageUrl: (thumbnails.maxres ?? thumbnails.high ?? thumbnails.default).url,
    link: `https://youtube.com/channel/${channel.id}`,
  };
};

const fetchPlaylist = async (playlistId: string) => {
  const [playlist] = await fetchFromYouTubeApi('playlists', { part: 'snippet', id: playlistId }, playlistSchema);
  const channel = playlist ? await fetchChannel(playlist.snippet.channelId) : undefined;

  if (!playlist || !channel) {
    return undefined;
  }

  return {
    id: playlist.id,
    name: playlist.id.startsWith('UU') ? `${channel.name} (Members-Only)` : playlist.snippet.title,
    description: playlist.snippet.description,
    imageUrl: channel.imageUrl,
    link: `https://youtube.com/playlist?list=${playlist.id}`,
  };
};

// playlistItems.list returns at most 50 items per page; walk the pages so
// feeds can hold more videos, stopping early once the configured maximum is
// reached.
const fetchAllPlaylistItems = async (playlistId: string) => {
  const allItems: z.infer<typeof playlistItemSchema>[] = [];
  let pageToken: string | undefined;

  do {
    const parameters: Record<string, string> = {
      part: 'snippet',
      maxResults: '50',
      playlistId,
    };

    if (pageToken) {
      parameters.pageToken = pageToken;
    }

    const page = await fetch(`https://www.googleapis.com/youtube/v3/playlistItems?${new URLSearchParams(parameters)}`, {
      headers: { 'X-Goog-Api-Key': config.youtubeApiKey },
    })
      .then(async (response) => {
        const data = await response.json();

        if (!response.ok) {
          throw new Error(data.error.message);
        }

        return data;
      })
      .then((data) =>
        z.object({ items: z.array(playlistItemSchema).default([]), nextPageToken: z.string().optional() }).parse(data),
      )
      .catch((error) => {
        console.error(`YouTube API request failed (playlistItems) - ${error.message}`);
        return { items: [], nextPageToken: undefined };
      });

    allItems.push(...page.items);
    pageToken = page.nextPageToken;

    if (config.maxItems && allItems.length >= config.maxItems) {
      break;
    }
  } while (pageToken);

  return allItems;
};

export const fetchVideosForFeed = withCache(cacheOptions, async (feedId: string) => {
  const playlistItems = await fetchAllPlaylistItems(feedId.replace(/^UC/, 'UU'));

  if (playlistItems.length === 0) {
    return [];
  }

  const videoIds = playlistItems.map(({ snippet }) => snippet.resourceId.videoId);
  const videos: z.infer<typeof videoSchema>[] = [];

  // videos.list accepts at most 50 ids per request
  for (let i = 0; i < videoIds.length; i += 50) {
    videos.push(
      ...(await fetchFromYouTubeApi(
        'videos',
        { part: 'snippet,contentDetails,status', id: videoIds.slice(i, i + 50).join(',') },
        videoSchema,
      )),
    );
  }

  return videos
    .filter(
      ({ snippet, contentDetails, status }) =>
        status.uploadStatus === 'processed' &&
        status.privacyStatus !== 'private' &&
        snippet.liveBroadcastContent === 'none' &&
        contentDetails.duration >= config.minimumVideoDuration,
    )
    .map((video) => {
      const addedToPlaylistAt = playlistItems.find(({ snippet }) => snippet.resourceId.videoId === video.id)?.snippet
        .publishedAt;

      return {
        id: video.id,
        title: video.snippet.title,
        description: video.snippet.description,
        duration: video.contentDetails.duration,
        date:
          addedToPlaylistAt && addedToPlaylistAt > video.snippet.publishedAt
            ? addedToPlaylistAt
            : video.snippet.publishedAt,
        link: getVideoLink(video.id),
      };
    })
    .sort((a, b) => b.date.getTime() - a.date.getTime())
    .slice(0, config.maxItems);
});
