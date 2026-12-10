import { getCommentsFeed, getGroupFeed, getPageFeed, getPhotosFeed, getReelsFeed, getSearchFeed } from '../platforms/facebook';
import type { Routes } from './types';

export const facebook: Routes = {
    '/page/:id': ({ id }) => getPageFeed(id),
    '/group/:id': ({ id }) => getGroupFeed(id),
    '/photos/:id': ({ id }) => getPhotosFeed(id),
    '/reels/:id': ({ id }) => getReelsFeed(id),
    '/search/:keyword': ({ keyword }) => getSearchFeed(keyword),
    '/comments/:id': ({ id }) => getCommentsFeed(id),
};
