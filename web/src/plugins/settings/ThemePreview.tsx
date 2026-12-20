import { PALETTE, type ThemeId } from '@nota-bene/shared';
import { Button, ProfileMark } from '@/sdk/ui';

const PROFILE = { id: 'main', name: 'main', colour: PALETTE[0]!, icon: null };

/**
 * A small window drawn in `id`'s own tokens (data-theme re-scopes them) with the app's real classes: the header, a
 * message and a reply, code, a diff, buttons, a comment. Static markup, so it needs no store; the texts are code, file
 * names and Lorem ipsum, the same in every language.
 */
export function ThemePreview({ id }: { id: ThemeId }) {
  return (
    <div data-theme-preview data-theme={id} aria-hidden inert
      className="overflow-hidden rounded-lg border border-border bg-background text-xs text-foreground shadow-sm">
      <div className="flex h-8 items-center gap-2 border-b border-border-soft bg-chrome px-3 text-muted-foreground">
        <span className="font-semibold text-foreground">my-app</span>
        <span className="inline-flex items-center gap-1 rounded-full border border-border px-1.5 text-[0.6875rem] leading-4">
          <ProfileMark tag={PROFILE} size={12} />{PROFILE.name}
        </span>
      </div>
      <div className="grid-pane p-2.5">
        <div className="md-tight flex flex-col gap-2 rounded-lg border border-border-soft bg-card px-3 py-2.5 leading-normal">
          <div className="rounded-[10px] border border-border-soft bg-muted/55 px-2.5 py-1">
            <div className="font-mono text-[0.625rem] text-muted-foreground">12:04</div>
            Lorem ipsum dolor sit amet?
          </div>
          <div className="md">
            <p>Sed do <code>parse()</code> eiusmod, <a href="#preview">README.md</a>.</p>
            <pre><code className="hljs">
              <span className="hljs-comment">{'// lorem ipsum'}</span>{'\n'}
              <span className="hljs-keyword">const</span> n = <span className="hljs-title function_">parse</span>(<span className="hljs-string">"a"</span>, <span className="hljs-number">42</span>);
            </code></pre>
            <pre><code className="hljs">
              <span className="hljs-deletion">{'- const n = 1;'}</span>{'\n'}
              <span className="hljs-addition">{'+ const n = 42;'}</span>
            </code></pre>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[10rem] flex-1 rounded-[10px] border border-border-soft bg-card/50 px-2.5 py-1.5">
              <div className="font-mono text-[0.625rem] text-muted-foreground">app.ts:2</div>
              <div className="truncate border-l-2 border-nb-accent pl-2 text-muted-foreground">const n = 42;</div>
              Lorem ipsum.
            </div>
            <Button size="xs">Lorem</Button>
            <Button size="xs" variant="outline">Ipsum</Button>
          </div>
          <div className="text-muted-foreground">src/app.ts · +1 −1</div>
        </div>
      </div>
    </div>
  );
}
