import { getPostDetail as getFacebookPost } from '../platforms/facebook';
import { getPostDetail as getInstagramPost } from '../platforms/instagram';
import { getPostDetail as getThreadsPost } from '../platforms/threads';
import { getVideoDetail as getTiktokVideo } from '../platforms/tiktok';
import { getTweetDetail } from '../platforms/twitter';
import { tweetIdOf } from '../platforms/twitter-post';
import { getVideoDetail as getYoutubeVideo } from '../platforms/youtube';
import type { DetailRoutes } from './types';

// `:id` is an id or a URL (percent-encoded), the platform's own id format is converted by each function.
export const details: Record<string, DetailRoutes> = {
    twitter: { '/tweet/:id': ({ id }) => getTweetDetail(tweetIdOf(id)) },
    threads: { '/post/:id': ({ id }) => getThreadsPost(id) },
    instagram: { '/post/:id': ({ id }) => getInstagramPost(id) },
    facebook: { '/post/:id': ({ id }) => getFacebookPost(id) },
    tiktok: { '/video/:id': ({ id }) => getTiktokVideo(id) },
    youtube: { '/video/:id': ({ id }) => getYoutubeVideo(id) },
};
