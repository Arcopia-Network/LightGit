import { File, Folder, Link as LinkIcon, CodeCommit } from '@gravity-ui/icons';
import NextLink from 'next/link';
import type { TreeEntry } from '@/lib/types';
import { treeUrl } from '@/lib/paths';
import { RelativeTime } from '@/components/ui/time';
import { Stagger, StaggerItem } from '@/components/ui/motion';

export function FileTree({ owner, repo, refName, path, entries }: { owner: string; repo: string; refName: string; path: string; entries: TreeEntry[] }) {
  const parent = path.split('/').slice(0, -1).join('/');
  return (
    <div className="overflow-hidden rounded-b-2xl" data-testid="file-tree">
      <Stagger>
        {path ? (
          <NextLink href={treeUrl(owner, repo, refName, parent)} className="flex items-center gap-3 border-t border-separator px-4 py-2 text-sm hover:bg-default/60">
            <Folder className="size-4 text-accent" />
            <span>..</span>
          </NextLink>
        ) : null}
        {entries.map((e) => {
          const Icon = e.type === 'dir' ? Folder : e.type === 'submodule' ? CodeCommit : e.type === 'symlink' ? LinkIcon : File;
          return (
            <StaggerItem key={e.path}>
              <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-4 border-t border-separator px-4 py-2 text-sm hover:bg-default/60">
                <NextLink href={treeUrl(owner, repo, refName, e.path)} className="flex min-w-0 items-center gap-3 hover:text-accent hover:underline" data-testid="tree-entry">
                  <Icon className={`size-4 shrink-0 ${e.type === 'dir' ? 'text-accent' : 'text-muted'}`} />
                  <span className="truncate">{e.name}</span>
                  {e.isLfs ? <span className="rounded-full border border-separator px-1.5 text-[10px] text-muted">LFS</span> : null}
                </NextLink>
                <span className="truncate text-muted">
                  {e.lastCommit ? (
                    <NextLink className="hover:text-accent hover:underline" href={`/${owner}/${repo}/commit/${e.lastCommit.sha}`}>
                      {e.lastCommit.title}
                    </NextLink>
                  ) : null}
                </span>
                <span className="whitespace-nowrap text-right text-xs text-muted">{e.lastCommit ? <RelativeTime date={e.lastCommit.date} /> : null}</span>
              </div>
            </StaggerItem>
          );
        })}
      </Stagger>
    </div>
  );
}
