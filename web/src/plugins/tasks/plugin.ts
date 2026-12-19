import type { FC } from 'react';
import type { WithSlice } from '@reduxjs/toolkit';
import { definePlugin } from '@/sdk';
import { selectRunningCount, tasksUiSlice, toggleDrawer } from './slice.ts';
import { CardMenu } from './CardMenu.tsx';
import { shellTab, type ShellTab } from './ShellView.tsx';
import { TasksDrawer } from './TasksDrawer.tsx';
import { TasksIndicator } from './TasksIndicator.tsx';

declare module '@/sdk' {
  interface Services { tasks: TasksService }
  interface TabKinds { shell: ShellTab }
  interface PluginState extends WithSlice<typeof tasksUiSlice> {}
}

/** The background tasks as other plugins' views control them (issue 545), provided by the tasks plugin. */
export interface TasksService {
  /** Stop and To background for the task of the call `call`, while one runs (nothing otherwise) */
  CallMenu: FC<{ call: string }>;
}

export const tasksPlugin = definePlugin({
  id: 'tasks',
  slices: [tasksUiSlice],
  // the server counts its own running tasks too
  pause: (s) => selectRunningCount(s) === 0,
  tabs: [shellTab],
  slots: [{ slot: 'panes', order: 10, render: TasksDrawer }, { slot: 'footer', order: 10, render: TasksIndicator }],
  // Alt+T, in a field too (also on a Mac, where Option+T is the † key): the drawer of background tasks. Alt+Shift+T reopens a tab
  tasks: { CallMenu: CardMenu },
  commands: [{ id: 'hk_tasks', codes: ['KeyT'], mods: { alt: true }, inFields: true, order: 130, run: ({ store }) => void store.dispatch(toggleDrawer()) }],
});
