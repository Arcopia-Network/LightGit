'use client';

import { Alert, Button, Card, Form, Input, Label, Radio, RadioGroup, TextArea, TextField, toast } from '@heroui/react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useState, type ReactNode } from 'react';
import { api, ApiError, encodePath, errorMessage } from '@/lib/api';
import { treeUrl } from '@/lib/paths';
import { Markdown } from '@/components/markdown/markdown';

type Mode = 'new' | 'edit' | 'delete' | 'upload';

interface Props {
  mode: Mode;
  owner: string;
  repo: string;
  branch: string;
  /** Directory (new / upload) or file path (edit / delete) */
  path: string;
  initialContent?: string;
  sha?: string;
  canPushToBranch: boolean;
}

/** Commit section shared by create / edit / delete / upload */
function CommitBox({ branch, defaultMessage, pending, submitLabel, children }: { branch: string; defaultMessage: string; pending: boolean; submitLabel: string; children?: ReactNode }) {
  const t = useTranslations('repo');
  const [target, setTarget] = useState('direct');
  return (
    <Card className="p-2" data-testid="commit-box">
      <Card.Header>
        <Card.Title>{t('commitChanges')}</Card.Title>
      </Card.Header>
      <Card.Content className="flex flex-col gap-3">
        {children}
        <TextField name="message" defaultValue={defaultMessage} isRequired>
          <Label>{t('commitMessage')}</Label>
          <Input />
        </TextField>
        <TextField name="description">
          <Label>{t('commitDescription')}</Label>
          <TextArea rows={3} />
        </TextField>
        <RadioGroup value={target} onChange={setTarget} name="target">
          <Radio value="direct">
            <Radio.Content>
              <Radio.Control>
                <Radio.Indicator />
              </Radio.Control>
              {t('commitDirectly', { branch })}
            </Radio.Content>
          </Radio>
          <Radio value="branch">
            <Radio.Content>
              <Radio.Control>
                <Radio.Indicator />
              </Radio.Control>
              {t('commitNewBranch')}
            </Radio.Content>
          </Radio>
        </RadioGroup>
        {target === 'branch' ? (
          <TextField name="newBranch" isRequired defaultValue={`patch-${Date.now().toString(36)}`}>
            <Label>{t('newBranchName')}</Label>
            <Input className="font-mono" />
          </TextField>
        ) : null}
        <Button type="submit" isPending={pending} className="self-end" data-testid="commit-submit">
          {submitLabel}
        </Button>
      </Card.Content>
    </Card>
  );
}

function readMessage(d: FormData) {
  const msg = String(d.get('message') ?? '').trim();
  const desc = String(d.get('description') ?? '').trim();
  return desc ? `${msg}\n\n${desc}` : msg;
}

export function FileEditor({ mode, owner, repo, branch, path, initialContent = '', sha }: Props) {
  const t = useTranslations('repo');
  const tc = useTranslations('common');
  const router = useRouter();
  const dir = mode === 'edit' || mode === 'delete' ? path.split('/').slice(0, -1).join('/') : path;
  const [name, setName] = useState(mode === 'edit' ? (path.split('/').pop() ?? '') : '');
  const [content, setContent] = useState(initialContent);
  const [preview, setPreview] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const base = `/repos/${owner}/${repo}`;
  const fullPath = [dir, name].filter(Boolean).join('/');

  const onSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const d = new FormData(e.currentTarget);
    const message = readMessage(d);
    const newBranch = d.get('target') === 'branch' ? String(d.get('newBranch') ?? '') : undefined;
    setPending(true);
    setError(null);
    try {
      let res: { branch: string; commit: { sha: string } };
      if (mode === 'delete') {
        res = await api.request(`${base}/contents/${encodePath(path)}`, { method: 'DELETE', body: { message, branch, newBranch, sha } });
      } else if (mode === 'upload') {
        const payload = await Promise.all(
          files.map(
            (f) =>
              new Promise<{ path: string; content: string }>((resolve, reject) => {
                const r = new FileReader();
                r.onload = () => resolve({ path: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name, content: String(r.result).split(',')[1] ?? '' });
                r.onerror = () => reject(r.error);
                r.readAsDataURL(f);
              }),
          ),
        );
        res = await api.post(`${base}/upload`, { message, branch, newBranch, directory: dir, files: payload });
      } else {
        res = await api.post(`${base}/contents/${encodePath(fullPath)}`, {
          content,
          message,
          branch,
          newBranch,
          ...(mode === 'edit' ? { sha, ...(fullPath !== path ? { fromPath: path } : {}) } : {}),
        });
      }
      toast.success(t('fileCommitted', { sha: res.commit.sha.slice(0, 7) }));
      if (newBranch) router.push(`/${owner}/${repo}/compare/${encodePath(branch)}...${encodePath(newBranch)}`);
      else router.push(mode === 'delete' || mode === 'upload' ? treeUrl(owner, repo, res.branch, dir) : treeUrl(owner, repo, res.branch, fullPath));
      router.refresh();
    } catch (err) {
      setError(err instanceof ApiError && err.status === 409 ? t('staleEdit') : errorMessage(err));
      setPending(false);
    }
  };

  const defaultMessage =
    mode === 'delete' ? `Delete ${path}` : mode === 'upload' ? 'Add files via upload' : mode === 'edit' ? `Update ${path.split('/').pop()}` : `Create ${name || 'new file'}`;

  return (
    <Form onSubmit={onSubmit} className="flex flex-col gap-4" data-testid={`editor-${mode}`}>
      {error ? (
        <Alert status="danger">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description>{error}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      {mode === 'new' || mode === 'edit' ? (
        <Card className="overflow-hidden p-0">
          <div className="flex flex-wrap items-center gap-2 border-b border-separator px-4 py-2.5">
            <span className="font-mono text-sm text-muted">
              {repo}/{dir ? `${dir}/` : ''}
            </span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              placeholder={t('fileName')}
              aria-label={t('fileName')}
              className="h-8 w-64 rounded-lg border border-separator bg-surface px-2 font-mono text-sm outline-none focus:border-accent"
              data-testid="file-name"
            />
            {/\.(md|markdown)$/i.test(name) ? (
              <Button size="sm" variant="ghost" className="ml-auto" onPress={() => setPreview((p) => !p)}>
                {preview ? tc('edit') : tc('markdownPreview')}
              </Button>
            ) : null}
          </div>
          {preview ? (
            <div className="min-h-80 p-6">
              <Markdown text={content} context={`${owner}/${repo}`} />
            </div>
          ) : (
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              spellCheck={false}
              aria-label={t('fileContent')}
              className="block min-h-[28rem] w-full resize-y bg-[var(--lg-code-bg)] p-4 font-mono text-[13px] leading-6 outline-none"
              onKeyDown={(e) => {
                if (e.key === 'Tab') {
                  e.preventDefault();
                  const el = e.currentTarget;
                  const s = el.selectionStart;
                  setContent(`${content.slice(0, s)}  ${content.slice(el.selectionEnd)}`);
                  requestAnimationFrame(() => el.setSelectionRange(s + 2, s + 2));
                }
              }}
              data-testid="file-content"
            />
          )}
        </Card>
      ) : null}
      {mode === 'upload' ? (
        <label
          className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-separator bg-surface px-6 py-14 text-center text-sm text-muted hover:border-accent"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            setFiles(Array.from(e.dataTransfer.files));
          }}
        >
          <input type="file" multiple className="sr-only" onChange={(e) => setFiles(Array.from(e.target.files ?? []))} data-testid="upload-input" />
          <span className="font-semibold text-foreground">{t('uploadFiles')}</span>
          {files.length ? (
            <ul className="mt-2 font-mono text-xs">
              {files.map((f) => (
                <li key={f.name}>{f.name}</li>
              ))}
            </ul>
          ) : null}
        </label>
      ) : null}
      {mode === 'delete' ? (
        <Alert status="warning">
          <Alert.Indicator />
          <Alert.Content>
            <Alert.Description className="font-mono">{path}</Alert.Description>
          </Alert.Content>
        </Alert>
      ) : null}
      <CommitBox branch={branch} defaultMessage={defaultMessage} pending={pending} submitLabel={t('commitChanges')} />
    </Form>
  );
}
