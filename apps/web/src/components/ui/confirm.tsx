'use client';

import { AlertDialog, Button, Input, TextField, Label } from '@heroui/react';
import { useTranslations } from 'next-intl';
import { useState, type ReactNode } from 'react';

interface Props {
  trigger: ReactNode;
  title: string;
  body?: ReactNode;
  confirmLabel: string;
  onConfirm: () => Promise<void> | void;
  danger?: boolean;
  /** Require typing this value to enable the confirm button */
  typeToConfirm?: string;
}

/** Confirmation dialog for destructive actions */
export function Confirm({ trigger, title, body, confirmLabel, onConfirm, danger = true, typeToConfirm }: Props) {
  const t = useTranslations('common');
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState(false);
  const [open, setOpen] = useState(false);
  return (
    <AlertDialog isOpen={open} onOpenChange={(o) => { setOpen(o); if (!o) setTyped(''); }}>
      {trigger}
      <AlertDialog.Backdrop>
        <AlertDialog.Container>
          <AlertDialog.Dialog className="sm:max-w-[440px]">
            <AlertDialog.Header>
              <AlertDialog.Icon status={danger ? 'danger' : 'accent'} />
              <AlertDialog.Heading>{title}</AlertDialog.Heading>
            </AlertDialog.Header>
            <AlertDialog.Body className="flex flex-col gap-3">
              {body ? <div className="text-sm text-muted">{body}</div> : null}
              {typeToConfirm ? (
                <TextField value={typed} onChange={setTyped} autoFocus>
                  <Label>{t('typeToConfirm', { value: typeToConfirm })}</Label>
                  <Input className="font-mono" data-testid="confirm-input" />
                </TextField>
              ) : null}
            </AlertDialog.Body>
            <AlertDialog.Footer>
              <Button slot="close" variant="tertiary">
                {t('cancel')}
              </Button>
              <Button
                variant={danger ? 'danger' : 'primary'}
                isPending={pending}
                isDisabled={Boolean(typeToConfirm) && typed !== typeToConfirm}
                data-testid="confirm-button"
                onPress={async () => {
                  setPending(true);
                  try {
                    await onConfirm();
                    setOpen(false);
                  } finally {
                    setPending(false);
                  }
                }}
              >
                {confirmLabel}
              </Button>
            </AlertDialog.Footer>
          </AlertDialog.Dialog>
        </AlertDialog.Container>
      </AlertDialog.Backdrop>
    </AlertDialog>
  );
}
