import { getChannelFeed } from '../platforms/telegram';
import type { Routes } from './types';

// Query option: before = a message number, for the page before it
export const telegram: Routes = {
    '/channel/:name': ({ name }, query) => getChannelFeed(name, query.before),
};
