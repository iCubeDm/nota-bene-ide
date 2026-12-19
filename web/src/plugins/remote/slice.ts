import { createSlice } from '@reduxjs/toolkit';
import type { RemoteState, ServerEvent } from '@nota-bene/shared';
import { serverEvent, type RootState } from '@/sdk';


type RemotePair = Extract<ServerEvent, { kind: 'remote-pair' }>;
type RemoteSlice = {
  /** null until the first `remote` event */
  state: RemoteState | null;
  /** the last outcome of this window's pairing, until the tab starts another or dismisses it */
  pair: RemotePair | null;
};

const initialState: RemoteSlice = { state: null, pair: null };

export const remoteSlice = createSlice({
  name: 'remote',
  initialState,
  reducers: {
    clearPair: (s) => { s.pair = null; },
  },
  extraReducers: (b) =>
    b.addCase(serverEvent, (s, a) => {
      const ev = a.payload;
      if (ev.kind === 'remote') s.state = ev.state;
      else if (ev.kind === 'remote-pair') s.pair = ev;
    }),
});

export const { clearPair } = remoteSlice.actions;
export const selectRemote = (s: RootState): RemoteSlice => s.remote;

export type Indicator = 'off' | 'connecting' | 'online' | 'trouble' | 'elsewhere';

/** What the header dot says. */
export function indicator(s: RemoteState | null): Indicator {
  if (s?.elsewhere) return 'elsewhere';
  if (!s || !s.configured || !s.enabled) return 'off';
  if (s.lastError || s.startError) return 'trouble';
  return s.online ? 'online' : 'connecting';
}
