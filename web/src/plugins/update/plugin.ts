import { definePlugin } from '@/sdk';
import { UpdateNotice } from './UpdateNotice.tsx';
import { updateSettings } from './settings.tsx';

export const updatePlugin = definePlugin({
  id: 'update', slots: [{ slot: 'header.end', order: 20, render: UpdateNotice }],
  settings: updateSettings,
});
