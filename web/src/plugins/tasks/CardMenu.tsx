import { useEffect, useState } from 'react';
import { useT, useAppSelector } from '@/sdk';
import { Popover, PopoverContent, PopoverTrigger } from '@/sdk/ui';
import { selectTaskControls, selectTaskIdByCall } from './slice.ts';
import { BackgroundButton, BTN, StopButton, useForeground } from './TaskButtons.tsx';

/**
 * The small menu on a subagent's card in the feed (Stop, To background), so the common case does not need the drawer.
 * Present only while a task of that call runs, and only on a server that has the controls.
 */
export function CardMenu({ call }: { call: string }) {
  const t = useT();
  const id = useAppSelector((s) => selectTaskIdByCall(s, call));
  const task = useAppSelector((s) => (id ? s.tasks[id] : undefined));
  const controls = useAppSelector(selectTaskControls);
  const foreground = useForeground(id);
  const [open, setOpen] = useState(false);
  useEffect(() => { if (!id) setOpen(false); }, [id]);
  if (!id || !task || !controls) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" data-anchor-skip data-agent-menu aria-label={t('taskMenu')} title={t('taskMenu')} className={`${BTN} px-1.5`}>⋯</button>
      </PopoverTrigger>
      <PopoverContent data-agent-menu-items className="flex flex-col gap-1 p-1.5">
        <StopButton id={id} className={`${BTN} w-full text-left whitespace-nowrap`} />
        {foreground && <BackgroundButton id={id} task={task} className={`${BTN} w-full text-left whitespace-nowrap`} after={() => setOpen(false)} />}
      </PopoverContent>
    </Popover>
  );
}
